import type { Caps, ConsoleSocket, ConsoleSocketFactory } from "./caps.js";
import { hubRequest } from "./hub-client.js";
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

/** Hub の URL から ConsoleInbox の WebSocket の URL を作る */
export function consoleSocketUrl(
  hubUrl: string,
  channel: "console/messages" | "conductor/inbox" = "console/messages",
): string {
  const base = hubUrl.replace(/\/+$/, "").replace(/^http/, "ws");
  return `${base}/v1/${channel}/socket`;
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

interface Listener extends ConsoleWaitLoopOptions {
  url: string;
  receive: () => Promise<unknown>;
  tick?: () => Promise<void>;
  signal?: AbortSignal;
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
    receive: Listener["receive"];
    tick?: Listener["tick"];
    signal?: AbortSignal;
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
    fetchNeeded = !(await deps.receive().then(
      () => true,
      () => false,
    ));
  }

  for (;;) {
    if (deps.signal?.aborted) return { provedAlive, openMs: 0, reason: "待ち受けを終了しました" };
    const waiting = nextEvent();
    const event = await Promise.race([waiting, deps.sleep(deps.pingMs).then(() => null)]);
    if (event !== null && pendingEvent === waiting) pendingEvent = null;
    if (event === null) {
      // ping の時刻。開く前なら何もしない (開くか切れるかを待つ)
      if (openedAt === null) continue;
      if (fetchNeeded) {
        fetchNeeded = !(await deps.receive().then(
          () => true,
          () => false,
        ));
      }
      await deps.tick?.().catch(() => undefined);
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
        fetchNeeded = !(await deps.receive().then(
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
        fetchNeeded = !(await deps.receive().then(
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
 * 再接続の待機ができない環境では未読を定期照会で回収する。
 */
export async function listen(caps: Caps, hubUrl: string, options: Listener): Promise<void> {
  const sleep = options.sleep ?? caps.clockSleep;
  if (!sleep) return;
  const now = options.now ?? (() => Date.now());
  const pingMs = options.pingMs ?? CONSOLE_SOCKET_PING_MS;
  let retryMs = CONSOLE_SOCKET_RETRY_MIN_MS;
  let failures = 0;
  let attempts = 0;
  while (
    !options.signal?.aborted &&
    (options.iterations === undefined || attempts < options.iterations)
  ) {
    attempts += 1;
    let outcome: ConnectionOutcome;
    try {
      const connect = options.connect ?? caps.consoleSocket ?? defaultConsoleSocketFactory();
      // 張り直すたびに今の認証で接続する (トークンの入れ替えに追随する)
      const token = caps.hubToken ? await caps.hubToken() : null;
      const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
      const socket = connect(options.url, headers);
      const close = () => socket.close(1000, "shutdown");
      options.signal?.addEventListener("abort", close, { once: true });
      try {
        outcome = await runConsoleSocket(caps, hubUrl, socket, {
          sleep,
          now,
          pingMs,
          failuresBefore: failures,
          receive: options.receive,
          tick: options.tick,
          signal: options.signal,
        });
      } catch (err) {
        close();
        throw err;
      } finally {
        options.signal?.removeEventListener("abort", close);
      }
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
    if (
      options.signal?.aborted ||
      (options.iterations !== undefined && attempts >= options.iterations)
    )
      break;
    await recordSocketEvent(caps, hubUrl, "conductor.console_socket_disconnected", {
      reason: outcome.reason,
      retry_ms: retryMs,
      failures,
    });
    try {
      await sleep(retryMs);
    } catch {
      // 待機できない環境で再接続を連打せず、未読は定期照会に任せる。
      return;
    }
    retryMs = Math.min(retryMs * 2, CONSOLE_SOCKET_RETRY_MAX_MS);
  }
}
