// Console の人間の発言の待ち受け (CN-12)。ConsoleInbox への長命の WebSocket 1 本を保ち、
// 知らせが届いた時点で未読を取り、控えに入れて送り出しを予約する。
// 55 秒ごとの長い待ち受けを張り直すと、そのたびに Durable Object が起こされるため張り直さない。
import { type ConsoleAttachmentMeta, consoleMessageHead } from "@quartetto/core/pure/console";
import type { Caps, ConsoleSocket, ConsoleSocketFactory } from "./caps.js";
import { checkTaskWorkers } from "./console-check.js";
import { noticeStaleHumans } from "./console-stale.js";
import { stopTaskWorkers } from "./console-stop.js";
import { hubGet, hubPost, hubRequest } from "./hub-client.js";
import { resetIdleStopBounce } from "./idle-stop.js";
import { noteConversation } from "./organizer.js";
import { state } from "./state.js";
import { consoleUtterance, recordUtteranceAsync } from "./utterances.js";
import { armFlush, confirmWake, enqueue, persistWakeQueue } from "./wake-queue.js";

/** 切れたときの張り直しの待ちの初め (CN-12)。倍々に増やし上限で止める */
export const CONSOLE_SOCKET_RETRY_MIN_MS = 1_000;
export const CONSOLE_SOCKET_RETRY_MAX_MS = 60_000;
/** 生存確認の ping の間隔。Hub 側は自動応答で pong を返すので Durable Object は起きない */
export const CONSOLE_SOCKET_PING_MS = 30_000;
/** ping への pong がこの間返らなければ、半分切れた接続とみて張り直す */
export const CONSOLE_SOCKET_PONG_TIMEOUT_MS = 2 * CONSOLE_SOCKET_PING_MS;
export const CONSOLE_SOCKET_PING = "ping";
export const CONSOLE_SOCKET_PONG = "pong";
export const CONSOLE_SOCKET_NOTIFY = "notify";

export interface ConsoleWaitMessage {
  id: string;
  action: string;
  ref: string | null;
  text: string | null;
  /** CN-26: 添付のメタ (実体は Hub から取って手元に保存する) */
  attachments?: ConsoleAttachmentMeta[];
}

/** 起こす文の「人間」の節の1行。会話に入ったかは起こす文の連番の目印で確かめる */
export function humanEventText(msg: ConsoleWaitMessage, attachmentPaths: string[] = []): string {
  const parts = [consoleMessageHead(msg.action, msg.ref), msg.text ?? ""].filter(
    (p) => p.length > 0,
  );
  const base = `(${msg.id}) ${parts.join(" ")}`;
  if (attachmentPaths.length === 0) return base;
  return `${base}\n  添付画像:\n${attachmentPaths.map((p) => `  - ${p}`).join("\n")}`;
}

/** CN-26: 添付の保存先 (ホームの下) */
export const ATTACHMENTS_DIR = ".local/share/quartetto/attachments";

const ATTACHMENT_EXT: Record<string, string> = {
  "image/webp": "webp",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/avif": "avif",
};

/**
 * CN-26: 添付の実体を Hub から取り、手元に保存して絶対パスを返す。
 * $.fs.write はテキスト専用なので、base64 の復号と書き込みは python3 に任せる
 */
export async function saveConsoleAttachment(
  caps: Caps,
  hubUrl: string,
  att: ConsoleAttachmentMeta,
): Promise<string> {
  const data = (await hubGet(caps.fetch, hubUrl, `/v1/console/attachments/${att.id}`)) as {
    data_base64?: string;
    mime?: string;
  } | null;
  if (!data?.data_base64) throw new Error("添付の実体が取れませんでした");
  const homeResult = await caps.processRun(["printenv", "HOME"]);
  const home = homeResult.exitCode === 0 ? homeResult.stdout.trim() : "";
  if (!home) throw new Error("HOME が分かりません");
  const dir = `${home}/${ATTACHMENTS_DIR}`;
  await caps.processRun(["mkdir", "-p", dir]);
  const ext = ATTACHMENT_EXT[data.mime ?? att.mime] ?? "bin";
  const path = `${dir}/${att.id}.${ext}`;
  const written = await caps.processRun(
    [
      "python3",
      "-c",
      "import sys, base64; open(sys.argv[1], 'wb').write(base64.b64decode(sys.stdin.read()))",
      path,
    ],
    { stdin: data.data_base64 },
  );
  if (written.exitCode !== 0) throw new Error("添付を保存できませんでした");
  return path;
}

/** pick は Hub で1回だけ効くので、待ち受け・見回り・ツールの後のどれが先に見つけても控えに1回だけ入る */
export async function pickConsoleMessages(
  caps: Caps,
  hubUrl: string,
  messages: readonly ConsoleWaitMessage[],
  now: number = Date.now(),
): Promise<string[]> {
  const picked: string[] = [];
  for (const msg of messages) {
    const ok = await hubPost(caps.fetch, hubUrl, `/v1/console/messages/${msg.id}/pick`, {}).catch(
      () => null,
    );
    if (!ok) continue;
    // Console の発言も端末の発言と同じ記録と分類にかける。pick は1回だけ効くので分類も1件1回
    const utterance = consoleUtterance(msg);
    if (utterance) {
      noteConversation({ humanAt: now });
      recordUtteranceAsync(
        caps.fetch,
        caps.modelComplete,
        caps.utteranceModel?.() ?? "haiku",
        hubUrl,
        utterance,
      );
    }
    // 現状確認は mod が返事を済ませるので、Conductor を起こさず、返事のガードにも載せない (お知らせの1行だけ)
    if (msg.action === "check" && msg.ref) {
      const checked = await checkTaskWorkers(caps, hubUrl, { id: msg.id, ref: msg.ref }).catch(
        () => null,
      );
      await hubPost(caps.fetch, hubUrl, `/v1/console/messages/${msg.id}/delivered`, {}).catch(
        () => undefined,
      );
      enqueue(
        {
          kind: "mod",
          ref: msg.id,
          action: "check",
          category: "info",
          text:
            checked?.infoLine ??
            `人間が ${msg.ref} の「現状確認」を押しましたが、mod は返事を出せませんでした`,
        },
        now,
      );
      picked.push(msg.id);
      continue;
    }
    // CN-13: この発言で起きたターンの返事には in_reply_to を付ける
    state.pendingConsoleReplyTo = msg.id;
    const attachmentPaths: string[] = [];
    for (const att of msg.attachments ?? []) {
      const saved = await saveConsoleAttachment(caps, hubUrl, att).catch(() => null);
      if (saved) attachmentPaths.push(saved);
    }
    // Console の「止める」は、Conductor のターンを待たずに mod がその場で Worker を止め、
    // 結果を Console に返す。Conductor には人間が止めたことと結果を起こしで知らせる
    const stopped =
      msg.action === "stop" && msg.ref
        ? await stopTaskWorkers(caps, hubUrl, { id: msg.id, ref: msg.ref }).catch(() => null)
        : null;
    enqueue(
      {
        kind: "human",
        // 同じ ref への同じ action (go の連打など) は1件にまとめる。ref の無い発言は1件ずつ
        ref: msg.ref && msg.action !== "note" ? msg.ref : msg.id,
        action: msg.action,
        category: "human",
        text: stopped
          ? `${humanEventText(msg, attachmentPaths)}\n  人間が「止める」を押しました。${stopped.wakeNote}`
          : humanEventText(msg, attachmentPaths),
        messageId: msg.id,
      },
      now,
    );
    picked.push(msg.id);
  }
  if (picked.length > 0) {
    // 人間の新しい発言が来たら、止まりの差し戻しを再び出せるようにする (idle-stop.ts)
    resetIdleStopBounce();
    await persistWakeQueue(caps);
  }
  return picked;
}

/**
 * 未読の伝言を1回取り、控えに入れて数秒後の送り出しを予約する。
 * 接続の直後 (切れていた間の取りこぼし防止) と、知らせが届いたときに呼ぶ。
 */
export async function fetchPendingConsoleMessages(
  caps: Caps,
  hubUrl: string,
): Promise<{ received: number; picked: number }> {
  const out = (await hubGet(caps.fetch, hubUrl, "/v1/console/messages", {
    pending: "1",
  })) as { items?: ConsoleWaitMessage[] };
  const items = out.items ?? [];
  const picked = await pickConsoleMessages(caps, hubUrl, items);
  await confirmWake(caps, hubUrl).catch(() => undefined);
  await noticeStaleHumans(caps, hubUrl).catch(() => undefined);
  armFlush(caps, hubUrl);
  return { received: items.length, picked: picked.length };
}

/** 未読の取り込み1回分。待ち受けの知らせを受けたときと同じ口を使う */
export const consoleWaitOnce = fetchPendingConsoleMessages;

/** Hub の URL から ConsoleInbox の WebSocket の URL を作る */
export function consoleSocketUrl(hubUrl: string): string {
  const base = hubUrl.replace(/\/+$/, "").replace(/^http/, "ws");
  return `${base}/v1/console/messages/socket`;
}

/**
 * 組み込みの WebSocket (Node / Bun) は headers を受ける。
 * 無ければ例外にし、呼び出し側の指数の待ちで張り直す (失敗は Hub の記録に残す)。
 */
export function defaultConsoleSocketFactory(): ConsoleSocketFactory {
  const Ctor = (
    globalThis as {
      WebSocket?: new (url: string, init: unknown) => ConsoleSocket;
    }
  ).WebSocket;
  if (!Ctor) throw new Error("この実行環境には WebSocket がありません");
  return (url, headers) => new Ctor(url, { headers });
}

export interface ConsoleWaitLoopOptions {
  /** テスト用: 接続を試す回数の上限。実運用では渡さず途切れなく続ける */
  iterations?: number;
  sleep?: (ms: number) => Promise<void>;
  /** テスト用: WebSocket の作り方。省くと Caps.consoleSocket、それも無ければ組み込みを使う */
  connect?: ConsoleSocketFactory;
  /** テスト用: 接続の長さと pong の待ちを測る時計 */
  now?: () => number;
  /** テスト用: ping の間隔 */
  pingMs?: number;
}

type SocketEvent =
  | { type: "open" }
  | { type: "message"; data: unknown }
  | { type: "close" }
  | { type: "error" };

/** 接続の失敗と張り直しを Hub の記録に残す。届かなければ吸う (張り直しの記録で分かる) */
async function recordSocketEvent(
  caps: Caps,
  hubUrl: string,
  type: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await hubRequest(caps.fetch, hubUrl, "POST", "/v1/events", {
    body: { type, payload },
    maxTimeSeconds: 5,
    timeoutMs: 6_000,
  }).catch(() => undefined);
}

interface ConnectionOutcome {
  /** pong か知らせを受け、接続が生きていると確かめられたか */
  provedAlive: boolean;
  /** 接続が開いていた長さ (ms)。開く前に切れたら 0 */
  openMs: number;
  reason: string;
}

/**
 * 接続1本分の待ち受け。開いた直後に未読を1回取り、あとは閉じずに知らせを待つ。
 * ping のたびに、以前は待ち受けの周期で回していた確認 (届いたかの確かめ・
 * 長く届かない発言の知らせ) も回す。どちらも普段は Hub を呼ばない。
 */
async function runConsoleSocket(
  caps: Caps,
  hubUrl: string,
  socket: ConsoleSocket,
  deps: {
    sleep: (ms: number) => Promise<void>;
    now: () => number;
    pingMs: number;
    /** 前の接続が切れていた回数。開いた時点で張り直しの記録を残す */
    failuresBefore: number;
  },
): Promise<ConnectionOutcome> {
  const queue: SocketEvent[] = [];
  let wake: (() => void) | null = null;
  const push = (event: SocketEvent) => {
    queue.push(event);
    wake?.();
    wake = null;
  };
  socket.addEventListener("open", () => push({ type: "open" }));
  socket.addEventListener("message", (event) => push({ type: "message", data: event.data }));
  socket.addEventListener("close", () => push({ type: "close" }));
  socket.addEventListener("error", () => push({ type: "error" }));
  // ping の待ちに負けた回の待ち受けを使い回す。作り直すと、負けた側が
  // 後から届いた知らせを食べてしまい、閉じたことにも気づけなくなる。
  // 実際に受け取ったときだけ pendingEvent を捨てる
  let pendingEvent: Promise<SocketEvent> | null = null;
  const nextEvent = (): Promise<SocketEvent> => {
    pendingEvent ??=
      queue.length > 0
        ? Promise.resolve(queue.shift() as SocketEvent)
        : new Promise<SocketEvent>((resolve) => {
            wake = () => resolve(queue.shift() as SocketEvent);
          });
    return pendingEvent;
  };

  let provedAlive = false;
  let openedAt: number | null = socket.readyState === 1 ? deps.now() : null;
  let pingSentAt: number | null = null;
  // 未読の取り込みに失敗したら、次の ping で取り直す (知らせを取りこぼさない)
  let fetchNeeded = openedAt !== null;
  if (fetchNeeded && deps.failuresBefore > 0) {
    void recordSocketEvent(caps, hubUrl, "conductor.console_socket_reconnected", {
      failures: deps.failuresBefore,
    });
  }
  if (fetchNeeded) {
    fetchNeeded = !(await fetchPendingConsoleMessages(caps, hubUrl).then(
      () => true,
      () => false,
    ));
  }

  for (;;) {
    const waiting = nextEvent();
    const event = await Promise.race([
      waiting,
      deps
        .sleep(deps.pingMs)
        .then(() => null)
        .catch(() => null),
    ]);
    if (event !== null && pendingEvent === waiting) pendingEvent = null;
    if (event === null) {
      // ping の時刻。開く前なら何もしない (開くか切れるかを待つ)
      if (openedAt === null) continue;
      if (fetchNeeded) {
        fetchNeeded = !(await fetchPendingConsoleMessages(caps, hubUrl).then(
          () => true,
          () => false,
        ));
      }
      await confirmWake(caps, hubUrl).catch(() => undefined);
      await noticeStaleHumans(caps, hubUrl).catch(() => undefined);
      armFlush(caps, hubUrl);
      if (pingSentAt !== null && deps.now() - pingSentAt >= CONSOLE_SOCKET_PONG_TIMEOUT_MS) {
        try {
          socket.close(1000, "pong timeout");
        } catch {
          // 既に閉じている
        }
        return {
          provedAlive,
          openMs: deps.now() - openedAt,
          reason: "pong が返らないため閉じました",
        };
      }
      try {
        socket.send(CONSOLE_SOCKET_PING);
        pingSentAt ??= deps.now();
      } catch {
        return { provedAlive, openMs: deps.now() - openedAt, reason: "ping を送れませんでした" };
      }
      continue;
    }
    if (event.type === "open") {
      if (openedAt === null) {
        openedAt = deps.now();
        if (deps.failuresBefore > 0) {
          void recordSocketEvent(caps, hubUrl, "conductor.console_socket_reconnected", {
            failures: deps.failuresBefore,
          });
        }
        // 張り直しの直後に、切れていた間の伝言を取りこぼさないよう未読を1回取る
        fetchNeeded = !(await fetchPendingConsoleMessages(caps, hubUrl).then(
          () => true,
          () => false,
        ));
      }
      continue;
    }
    if (event.type === "message") {
      if (event.data === CONSOLE_SOCKET_PONG) {
        provedAlive = true;
        pingSentAt = null;
        continue;
      }
      if (event.data === CONSOLE_SOCKET_NOTIFY) {
        provedAlive = true;
        pingSentAt = null;
        // 知らせが続けて届いていたら、未読の取り込みは1回にまとめる
        while (queue[0]?.type === "message" && queue[0].data === CONSOLE_SOCKET_NOTIFY) {
          queue.shift();
        }
        fetchNeeded = !(await fetchPendingConsoleMessages(caps, hubUrl).then(
          () => true,
          () => false,
        ));
      }
      continue;
    }
    // close / error: どちらが先でも1回だけ張り直しへ進む
    return {
      provedAlive,
      openMs: openedAt === null ? 0 : deps.now() - openedAt,
      reason: event.type === "close" ? "接続が閉じました" : "接続でエラーが起きました",
    };
  }
}

/**
 * 待ち受けを途切れなく続ける (CN-12)。接続は1本を保ち、切れたら指数の待ち
 * (1 秒から倍々、上限 60 秒) で張り直す。張り直すたびに今の認証で接続する。
 * 待ちは $.clock.sleep (Caps.clockSleep) で行う (F-39)。setTimeout は使わない。
 * 待ちそのものが失敗しても、待ち受けは止めない。
 */
export async function consoleWaitLoop(
  caps: Caps,
  hubUrl: string,
  options: ConsoleWaitLoopOptions = {},
): Promise<void> {
  const sleep = options.sleep ?? caps.clockSleep ?? (async () => undefined);
  const now = options.now ?? (() => Date.now());
  const pingMs = options.pingMs ?? CONSOLE_SOCKET_PING_MS;
  let retryMs = CONSOLE_SOCKET_RETRY_MIN_MS;
  let failures = 0;
  let attempts = 0;
  while (options.iterations === undefined || attempts < options.iterations) {
    attempts += 1;
    let outcome: ConnectionOutcome;
    try {
      const connect = options.connect ?? caps.consoleSocket ?? defaultConsoleSocketFactory();
      // 張り直すたびに今の認証で接続する (トークンの入れ替えに追随する)
      const token = caps.hubToken ? await caps.hubToken() : null;
      const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
      const socket = connect(consoleSocketUrl(hubUrl), headers);
      outcome = await runConsoleSocket(caps, hubUrl, socket, {
        sleep,
        now,
        pingMs,
        failuresBefore: failures,
      });
    } catch (err) {
      outcome = {
        provedAlive: false,
        openMs: 0,
        reason: `接続できませんでした: ${String(err)}`,
      };
    }
    // 生きていると確かめられた接続、または長く開いていた接続の後は、待ちを初めに戻す。
    // 開いてすぐ切れる接続が続く間は待ちを伸ばし続ける
    if (outcome.provedAlive || outcome.openMs >= CONSOLE_SOCKET_RETRY_MAX_MS) {
      retryMs = CONSOLE_SOCKET_RETRY_MIN_MS;
      failures = 0;
    }
    failures += 1;
    if (options.iterations !== undefined && attempts >= options.iterations) break;
    await recordSocketEvent(caps, hubUrl, "conductor.console_socket_disconnected", {
      reason: outcome.reason,
      retry_ms: retryMs,
      failures,
    });
    try {
      await sleep(retryMs);
    } catch {
      // 待ちの失敗は吸って、次の接続へ進む
    }
    retryMs = Math.min(retryMs * 2, CONSOLE_SOCKET_RETRY_MAX_MS);
  }
}

/** session.start から待ち受けを始める。二重には始めない */
export function startConsoleWaitLoop(caps: Caps, hubUrl: string): void {
  if (state.consoleWaitStarted) return;
  state.consoleWaitStarted = true;
  void consoleWaitLoop(caps, hubUrl).catch(() => undefined);
}
