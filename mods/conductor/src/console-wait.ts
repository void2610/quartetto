// Console の人間の発言の待ち受け (CN-12)。ポーリングではなく、届いた時点で Conductor を起こす。
// session.start から途切れなく続け、失敗したら 5 秒あけてやり直す。
import type { ConsoleAttachmentMeta } from "@quartetto/core/pure/console";
import { withBrief } from "./brief.js";
import type { Caps } from "./caps.js";
import { hubGet, hubPost } from "./hub-client.js";
import { state } from "./state.js";

/** 待ち受け1回の時間 (秒)。Hub の GET /v1/console/messages/wait の範囲は 1〜55 */
export const CONSOLE_WAIT_TIMEOUT_S = 55;
/** 失敗したときの間隔 (CN-12 (3)) */
export const CONSOLE_WAIT_RETRY_MS = 5_000;

export interface ConsoleWaitMessage {
  id: string;
  action: string;
  ref: string | null;
  text: string | null;
  /** CN-26: 添付のメタ (実体は Hub から取って手元に保存する) */
  attachments?: ConsoleAttachmentMeta[];
}

/** [qt-wake] で起こす文 (CN-12 (3))。CN-26: 保存した添付の絶対パスを末尾に並べる */
export function consoleWakeText(msg: ConsoleWaitMessage, attachmentPaths: string[] = []): string {
  const parts = [msg.action, msg.ref ?? "", msg.text ?? ""].filter((p) => p.length > 0);
  // FIX-63: id を入れ、会話に入ったかを id で確かめる
  const base = `[qt-wake] 人間（Console・${msg.id}）から：${parts.join(" ")}`;
  if (attachmentPaths.length === 0) return base;
  return `${base}\n添付画像:\n${attachmentPaths.map((p) => `- ${p}`).join("\n")}`;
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

/** FIX-63: 渡したのに会話に現れない発言を渡し直すまでの時間 */
export const REDELIVER_AFTER_MS = 60_000;
/** FIX-63: 渡す回数の上限。超えたら諦めて Hub に記録する */
export const MAX_DELIVERY_ATTEMPTS = 5;
/** FIX-63: 確かめに読む直近の発言の数 */
export const DELIVERY_CHECK_MESSAGES = 40;

/** 発言が Conductor の会話に入ったことを Hub に記録する (Console の吹き出しに出すため)。失敗しても配達は続ける */
export async function recordDelivered(caps: Caps, hubUrl: string, id: string): Promise<void> {
  await hubPost(caps.fetch, hubUrl, `/v1/console/messages/${id}/delivered`, {}).catch(
    () => undefined,
  );
}

/** 渡し直しを諦めた発言の失敗を Hub に記録する */
export async function recordDeliveryFailed(caps: Caps, hubUrl: string, id: string): Promise<void> {
  await hubPost(caps.fetch, hubUrl, `/v1/console/messages/${id}/delivery-failed`, {}).catch(
    () => undefined,
  );
}

/** FIX-63: 渡した結果を1行ずつ手元に残す (消えた理由を後で確かめるため) */
export async function logDelivery(caps: Caps, line: string): Promise<void> {
  if (typeof caps.processRun !== "function") return;
  await caps
    .processRun([
      "sh",
      "-c",
      'd="$HOME/.local/share/quartetto"; mkdir -p "$d" && printf "%s\\n" "$1" >> "$d/console-delivery.log"',
      "sh",
      line,
    ])
    .catch(() => undefined);
}

/** FIX-63: 控えの発言を1回渡し、$.prompt.submit の結果 (drop・例外) を記録する */
async function submitDelivery(caps: Caps, id: string, now: number): Promise<void> {
  const cur = state.pendingDeliveries[id];
  if (!cur) return;
  const attempt = cur.attempts + 1;
  state.pendingDeliveries = {
    ...state.pendingDeliveries,
    [id]: { ...cur, attempts: attempt, lastAt: now },
  };
  const dropOf = (result: unknown): string | null =>
    result && typeof result === "object" && "drop" in result
      ? String((result as { drop: unknown }).drop)
      : null;
  let outcome = "submitted";
  try {
    let drop = dropOf(await caps.promptSubmit(cur.text));
    // FIX-69: 人間がアプリで止めたセッションは、人間の入力が来るまで mod の通知を落とすので、人間の言葉として渡し直す
    if (drop && /stopped/i.test(drop) && caps.promptSubmitAsUser) {
      const first = drop;
      drop = dropOf(await caps.promptSubmitAsUser(cur.text));
      outcome = drop
        ? `drop: ${first} / asUser drop: ${drop}`
        : `asUser submitted (after drop: ${first})`;
    } else if (drop) {
      outcome = `drop: ${drop}`;
    }
  } catch (err) {
    outcome = `error: ${String(err)}`;
  }
  await persistPending(caps);
  await logDelivery(caps, `${new Date(now).toISOString()} ${id} attempt=${attempt} ${outcome}`);
}

/** FIX-69: 起動し直しで控えが消えないよう、手元のファイルにも残す */
export const PENDING_DELIVERIES_FILE = ".local/share/quartetto/pending-deliveries.json";

async function homeDir(caps: Caps): Promise<string> {
  if (typeof caps.processRun !== "function") return "";
  const r = await caps.processRun(["printenv", "HOME"]).catch(() => null);
  return r && r.exitCode === 0 ? r.stdout.trim() : "";
}

export async function persistPending(caps: Caps): Promise<void> {
  if (typeof caps.fsWrite !== "function") return;
  const home = await homeDir(caps);
  if (!home) return;
  await caps
    .fsWrite(`${home}/${PENDING_DELIVERIES_FILE}`, JSON.stringify(state.pendingDeliveries))
    .catch(() => undefined);
}

/** FIX-69: 起動し直した後、前の mod が渡し切れなかった控えを読み戻す */
export async function restorePending(caps: Caps): Promise<number> {
  if (typeof caps.fsRead !== "function") return 0;
  const home = await homeDir(caps);
  if (!home) return 0;
  try {
    const saved = JSON.parse(await caps.fsRead(`${home}/${PENDING_DELIVERIES_FILE}`)) as Record<
      string,
      { text: string; attempts: number; lastAt: number; via?: "tool_context" | "wake" }
    >;
    // 読み戻した控えはすぐ渡し直せるよう、最後に渡した時刻を古くする
    const restored = Object.fromEntries(
      Object.entries(saved).map(([id, d]) => [id, { ...d, lastAt: 0 }]),
    );
    state.pendingDeliveries = { ...restored, ...state.pendingDeliveries };
    return Object.keys(restored).length;
  } catch {
    return 0;
  }
}

/**
 * FIX-63: 別の経路 (FIX-57 のターンの途中の配達) で渡した発言も控えに入れ、
 * 会話に現れなければ [qt-wake] の文で渡し直せるようにする。
 * via が tool_context の控えは、console-deliver.ts が次のツールの結果にも載せ直す
 */
export function trackDelivery(
  id: string,
  wakeText: string,
  now: number = Date.now(),
  via?: "tool_context" | "wake",
): void {
  state.pendingDeliveries = {
    ...state.pendingDeliveries,
    [id]: { text: wakeText, attempts: 1, lastAt: now, ...(via ? { via } : {}) },
  };
}

/** 最後のツールの呼び出しからこの時間内なら、ターンの途中とみなす (1回の Bash の上限 10 分に合わせる) */
export const MID_TURN_WINDOW_MS = 10 * 60_000;
/** ターンの途中で発言を見送ったとき、待ち受けを次に回すまでの間隔 */
export const MID_TURN_DEFER_MS = 3_000;

/**
 * Conductor がターンの途中か。途中に $.prompt.submit で渡すと、ターンが終わるまで届かず
 * 待ち受けもそこで止まるため、発言はツールの結果の context (console-deliver.ts) に任せる
 */
export function isMidTurn(now: number = Date.now()): boolean {
  return (
    state.conductorWorking &&
    state.lastToolCallAt !== null &&
    now - state.lastToolCallAt < MID_TURN_WINDOW_MS
  );
}

/**
 * 発言を1件 pick して Conductor に渡す。pick できたものだけを渡し (二重に起こさない)、
 * 会話に入ったと確かめられるまで控えに残す (FIX-63)。見回り (wake.ts) からも同じ関数で渡す
 */
export async function deliverConsoleMessage(
  caps: Caps,
  hubUrl: string,
  msg: ConsoleWaitMessage,
  now: number = Date.now(),
): Promise<boolean> {
  if (isMidTurn(now)) return false;
  const picked = await hubPost(caps.fetch, hubUrl, `/v1/console/messages/${msg.id}/pick`, {}).catch(
    () => null,
  );
  if (!picked) return false;
  // CN-13: この発言で起きたターンの返事には in_reply_to を付ける
  state.pendingConsoleReplyTo = msg.id;
  // CN-26: 添付は先に手元へ保存し、保存できたものの絶対パスを文に入れる
  const attachmentPaths: string[] = [];
  for (const att of msg.attachments ?? []) {
    const saved = await saveConsoleAttachment(caps, hubUrl, att).catch(() => null);
    if (saved) attachmentPaths.push(saved);
  }
  state.pendingDeliveries = {
    ...state.pendingDeliveries,
    [msg.id]: {
      text: await withBrief(caps, hubUrl, consoleWakeText(msg, attachmentPaths)),
      attempts: 0,
      lastAt: now,
      via: "wake",
    },
  };
  await submitDelivery(caps, msg.id, now);
  return true;
}

/**
 * FIX-63: 控えの発言が会話に入ったかを直近の発言で確かめ、入っていれば控えから消す。
 * 渡してから REDELIVER_AFTER_MS たっても入っていなければ渡し直し、上限で諦めて Hub に記録する。
 * 直近の発言が読めない環境では、二重に渡さないよう何もしない
 */
/** 発言が会話に入ったときの文の目印 (待ち受け・見回りの文と、ターンの途中の文)。起動し直す前の会話にある古い文も照合する */
export function deliveryMarkers(id: string): string[] {
  return [
    `人間（Console・${id}）`,
    `Console で人間が発言しました（${id}）`,
    `Console から新しい伝言（${id}）`,
  ];
}

/**
 * 返事を書いたことを届いた証にする。ツールの結果に添えた文は会話の読み返しに出ないことがあるため、
 * 返事のツールの呼び出しで、未返事として控えていた発言と in_reply_to の発言を delivered にする
 */
export async function confirmByReply(
  caps: Caps,
  hubUrl: string,
  ids: readonly string[],
): Promise<number> {
  let confirmed = 0;
  for (const id of new Set(ids)) {
    if (!state.pendingDeliveries[id]) continue;
    const { [id]: _done, ...rest } = state.pendingDeliveries;
    state.pendingDeliveries = rest;
    await recordDelivered(caps, hubUrl, id);
    await logDelivery(caps, `${new Date().toISOString()} ${id} confirmed_by_reply`);
    confirmed += 1;
  }
  if (confirmed > 0) await persistPending(caps);
  return confirmed;
}

export async function confirmAndRedeliver(
  caps: Caps,
  hubUrl: string,
  now: number = Date.now(),
): Promise<{ confirmed: number; resent: number; gaveUp: number }> {
  const out = { confirmed: 0, resent: 0, gaveUp: 0 };
  const ids = Object.keys(state.pendingDeliveries);
  if (ids.length === 0 || !caps.recentMessages) return out;
  const recent = await caps.recentMessages(DELIVERY_CHECK_MESSAGES).catch(() => null);
  if (!recent) return out;
  for (const id of ids) {
    const cur = state.pendingDeliveries[id];
    if (!cur) continue;
    // id だけで見ると、調べ物で会話の一覧を出しただけで届いたと誤る。配達の文の目印で見る
    if (
      recent.some((m) => m.role === "user" && deliveryMarkers(id).some((k) => m.text.includes(k)))
    ) {
      const { [id]: _done, ...rest } = state.pendingDeliveries;
      state.pendingDeliveries = rest;
      await persistPending(caps);
      await recordDelivered(caps, hubUrl, id);
      out.confirmed += 1;
      if (cur.attempts > 1) {
        await logDelivery(
          caps,
          `${new Date(now).toISOString()} ${id} confirmed attempts=${cur.attempts}`,
        );
      }
      continue;
    }
    if (now - cur.lastAt < REDELIVER_AFTER_MS) continue;
    // FIX-69: ターンの途中は渡した文が会話に入るのを待っている (渡し直すと二重になる)。
    // tool_context で渡した分は、ターンの途中は console-deliver.ts が次のツールの結果に載せ直し、
    // ここではターンが終わってから [qt-wake] で渡し直す
    if (state.conductorWorking) continue;
    if (cur.attempts >= MAX_DELIVERY_ATTEMPTS) {
      const { [id]: _lost, ...rest } = state.pendingDeliveries;
      state.pendingDeliveries = rest;
      await persistPending(caps);
      out.gaveUp += 1;
      await logDelivery(
        caps,
        `${new Date(now).toISOString()} ${id} gave_up attempts=${cur.attempts}`,
      );
      await recordDeliveryFailed(caps, hubUrl, id);
      await hubPost(caps.fetch, hubUrl, "/v1/events", {
        type: "console.delivery_failed",
        payload: { message_id: id, attempts: cur.attempts },
      }).catch(() => undefined);
      continue;
    }
    await submitDelivery(caps, id, now);
    out.resent += 1;
  }
  return out;
}

/**
 * 待ち受けを1回行う。返った発言は pick し、pick できたものだけを [qt-wake] で起こす。
 * WK-05 の最短 5 分の間隔は Console の発言には掛けない (CN-12 (3))。
 */
export async function consoleWaitOnce(
  caps: Caps,
  hubUrl: string,
  timeoutS: number = CONSOLE_WAIT_TIMEOUT_S,
): Promise<{ received: number; woke: number }> {
  const out = (await hubGet(
    caps.fetch,
    hubUrl,
    "/v1/console/messages/wait",
    { timeout_s: String(timeoutS) },
    // CM-02: curl は --max-time = timeout_s + 10、$.process.run はそれより長く
    { maxTimeSeconds: timeoutS + 10, timeoutMs: (timeoutS + 20) * 1000 },
  )) as { items?: ConsoleWaitMessage[] };
  const items = out.items ?? [];
  let woke = 0;
  for (const msg of items) {
    if (await deliverConsoleMessage(caps, hubUrl, msg)) woke += 1;
  }
  // 未読があると待ち受けはすぐ返るので、ターンの途中で見送った分は少しあけてから回す
  if (items.length > 0 && woke === 0 && isMidTurn()) {
    await (caps.clockSleep?.(MID_TURN_DEFER_MS) ?? Promise.resolve()).catch(() => undefined);
  }
  return { received: items.length, woke };
}

export interface ConsoleWaitLoopOptions {
  /** テスト用: 回数の上限。実運用では渡さず途切れなく続ける */
  iterations?: number;
  sleep?: (ms: number) => Promise<void>;
  timeoutS?: number;
}

/**
 * 待ち受けを途切れなく続ける (CN-12 (3))。失敗したら 5 秒あけてやり直す。
 * 待ちは $.clock.sleep (Caps.clockSleep) で行う (F-39)。setTimeout は使わない。
 * 待ちそのものが失敗しても、待ち受けは止めない。
 */
export async function consoleWaitLoop(
  caps: Caps,
  hubUrl: string,
  options: ConsoleWaitLoopOptions = {},
): Promise<void> {
  const sleep = options.sleep ?? caps.clockSleep ?? (async () => undefined);
  let done = 0;
  while (options.iterations === undefined || done < options.iterations) {
    done += 1;
    try {
      await consoleWaitOnce(caps, hubUrl, options.timeoutS);
    } catch {
      if (options.iterations !== undefined && done >= options.iterations) break;
      try {
        await sleep(CONSOLE_WAIT_RETRY_MS);
      } catch {
        // 待ちの失敗は吸って、次の待ち受けへ進む
      }
    }
  }
}

/** session.start から待ち受けを始める。二重には始めない */
export function startConsoleWaitLoop(caps: Caps, hubUrl: string): void {
  if (state.consoleWaitStarted) return;
  state.consoleWaitStarted = true;
  void consoleWaitLoop(caps, hubUrl).catch(() => undefined);
}
