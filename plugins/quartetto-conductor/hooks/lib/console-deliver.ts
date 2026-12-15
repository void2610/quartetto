// FIX-57: prompt.submit はターンの合間にしか届かないので、ターンの途中の人間の発言はツールの結果の context で届ける
import type { Caps } from "./caps.js";
import { receiveInbox } from "./session-inbox.js";
import { state } from "./state.js";
import { carryHumanForToolContext } from "./wake-queue.js";

export interface ConsoleDeliverResult {
  /** この呼び出しで受信した発言の id */
  picked: string[];
  /** ツールの結果の context に載せる文 */
  appended: string[];
}

export async function deliverPendingConsoleMessages(
  caps: Caps,
  hubUrl: string,
  now: number = Date.now(),
): Promise<ConsoleDeliverResult> {
  const picked = await receiveInbox(caps, hubUrl).catch(() => []);
  if (state.inboxUntil <= Date.now()) return { picked, appended: [] };
  const text = await carryHumanForToolContext(caps, hubUrl, now);
  return { picked, appended: text ? [text] : [] };
}

/** 発言を載せる。拒否の結果には context が無いので、拒否の理由の文に足す */
export function withToolContext<T>(result: T, texts: string[]): T {
  if (texts.length === 0 || !result || typeof result !== "object") return result;
  const deny = (result as { deny?: unknown }).deny;
  if (typeof deny === "string") {
    return { ...(result as object), deny: `${deny}\n\n${texts.join("\n")}` } as T;
  }
  const prev = (result as { context?: readonly string[] }).context ?? [];
  return { ...(result as object), context: [...prev, ...texts] } as T;
}
