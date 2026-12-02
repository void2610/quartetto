// FIX-57: prompt.submit はターンの合間にしか届かないので、ターンの途中の人間の発言はツールの結果の context で届ける
import type { Caps } from "./caps.js";
import { type ConsoleWaitMessage, pickConsoleMessages } from "./console-wait.js";
import { hubGet } from "./hub-client.js";
import { carryHumanForToolContext } from "./wake-queue.js";

export interface ConsoleDeliverResult {
  /** この呼び出しで pick できた発言の id */
  picked: string[];
  /** ツールの結果の context に載せる文 */
  appended: string[];
}

/** 未読の発言を pick して控えに入れ、控えの人間の発言を「人間」だけの節の文にして返す */
export async function deliverPendingConsoleMessages(
  caps: Caps,
  hubUrl: string,
  now: number = Date.now(),
): Promise<ConsoleDeliverResult> {
  const out = (await hubGet(caps.fetch, hubUrl, "/v1/console/messages", {
    pending: "1",
  }).catch(() => ({ items: [] as ConsoleWaitMessage[] }))) as {
    items?: ConsoleWaitMessage[];
  };
  const picked = await pickConsoleMessages(caps, hubUrl, out.items ?? [], now);
  const text = await carryHumanForToolContext(caps, hubUrl, now);
  return { picked, appended: text ? [text] : [] };
}

/** 発言を載せられる結果か (拒否された呼び出しの結果には context が無い) */
export function canCarryContext(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  const deny = (result as { deny?: unknown }).deny;
  return typeof deny !== "string";
}

/** ツールの呼び出しの結果の context の末尾に発言の文を足す */
export function withToolContext<T>(result: T, texts: string[]): T {
  if (texts.length === 0 || !canCarryContext(result)) return result;
  const prev = (result as { context?: readonly string[] }).context ?? [];
  return { ...(result as object), context: [...prev, ...texts] } as T;
}
