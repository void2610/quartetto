// FIX-57: wake と待ち受けはターンの合間にしか届かないので、ツールの呼び出しのたびに未読を pick してそのターンへ届ける
import { withBrief } from "./brief.js";
import type { Caps } from "./caps.js";
import { markUnanswered } from "./console-reply-guard.js";
import {
  type ConsoleWaitMessage,
  logDelivery,
  recordDelivered,
  saveConsoleAttachment,
} from "./console-wait.js";
import { hubGet, hubPost } from "./hub-client.js";
import { state } from "./state.js";

/** ターンの途中で届ける人間の発言の文。添付は保存できたものの絶対パスを末尾に並べる (CN-26 と同じ形) */
export function consoleTurnMessageText(
  msg: ConsoleWaitMessage,
  attachmentPaths: string[] = [],
): string {
  const parts = [msg.action, msg.ref ?? "", msg.text ?? ""].filter((p) => p.length > 0);
  // FIX-63: id を入れ、会話に入ったかを id で確かめる
  const base = `Console で人間が発言しました（${msg.id}）：${parts.join(" ")}`;
  if (attachmentPaths.length === 0) return base;
  return `${base}\n添付画像:\n${attachmentPaths.map((p) => `- ${p}`).join("\n")}`;
}

export interface ConsoleDeliverResult {
  /** pick できた発言の id (pick は1回だけ効くので、二重配達の防止になる) */
  picked: string[];
  /** ツールの結果の context に載せる文 */
  appended: string[];
}

/**
 * 未読の人間の発言を全部 pick し、ツールの結果の context に載せる文として返す。
 * context はモデルがツールの結果の直後に必ず読む欄で、結果の形 (Bash の記録など) に左右されない。
 * pick に失敗した発言 (wake や待ち受けが先に pick した分) は届けない
 */
export async function deliverPendingConsoleMessages(
  caps: Caps,
  hubUrl: string,
): Promise<ConsoleDeliverResult> {
  const result: ConsoleDeliverResult = { picked: [], appended: [] };
  const out = (await hubGet(caps.fetch, hubUrl, "/v1/console/messages", {
    pending: "1",
  }).catch(() => ({ items: [] as ConsoleWaitMessage[] }))) as {
    items?: ConsoleWaitMessage[];
  };
  for (const msg of out.items ?? []) {
    const picked = await hubPost(
      caps.fetch,
      hubUrl,
      `/v1/console/messages/${msg.id}/pick`,
      {},
    ).catch(() => null);
    if (!picked) continue;
    result.picked.push(msg.id);
    // CN-13: ターンの途中で届けた発言でも、その後の返事には in_reply_to を付ける
    state.pendingConsoleReplyTo = msg.id;
    const attachmentPaths: string[] = [];
    for (const att of msg.attachments ?? []) {
      const saved = await saveConsoleAttachment(caps, hubUrl, att).catch(() => null);
      if (saved) attachmentPaths.push(saved);
    }
    result.appended.push(
      await withBrief(caps, hubUrl, consoleTurnMessageText(msg, attachmentPaths)),
    );
    // context は必ず読まれるので、載せた時点で会話に入ったものとして Hub に記録する
    await recordDelivered(caps, hubUrl, msg.id);
    markUnanswered([msg]);
    await logDelivery(caps, `${new Date().toISOString()} ${msg.id} attempt=1 tool_context`);
  }
  return result;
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
