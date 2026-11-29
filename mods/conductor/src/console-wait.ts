// Console の伝言の待ち受け (CN-12)。ポーリングではなく、届いた時点で Conductor を起こす。
// session.start から途切れなく続け、失敗したら 5 秒あけてやり直す。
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
}

/** [qt-wake] で起こす文 (CN-12 (3)) */
export function consoleWakeText(msg: ConsoleWaitMessage): string {
  const parts = [msg.action, msg.ref ?? "", msg.text ?? ""].filter((p) => p.length > 0);
  return `[qt-wake] 人間（Console）から：${parts.join(" ")}`;
}

/**
 * 待ち受けを1回行う。返った伝言は pick し、pick できたものだけを [qt-wake] で起こす。
 * WK-05 の最短 5 分の間隔は Console の伝言には掛けない (CN-12 (3))。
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
    const picked = await hubPost(
      caps.fetch,
      hubUrl,
      `/v1/console/messages/${msg.id}/pick`,
      {},
    ).catch(() => null);
    if (!picked) continue;
    // CN-13: この伝言で起きたターンの返事には in_reply_to を付ける
    state.pendingConsoleReplyTo = msg.id;
    await caps.promptSubmit(consoleWakeText(msg));
    woke += 1;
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
