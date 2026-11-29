// FIX-57: Console の伝言を、Conductor の作業中のターンへ届ける。
// wake と待ち受けはターンの合間にしか起こせない (prompt.submit はターンが
// 終わるまで届かない) ので、メインのループのツールの呼び出しが終わるたびに
// 未読を見て、pick してそのターンの中で届ける。
import { withBrief } from "./brief.js";
import type { Caps } from "./caps.js";
import {
  type ConsoleWaitMessage,
  consoleWakeText,
  saveConsoleAttachment,
  trackDelivery,
} from "./console-wait.js";
import { hubGet, hubPost } from "./hub-client.js";
import { state } from "./state.js";

/** ターンの途中で届ける伝言の文。添付は保存できたものの絶対パスを末尾に並べる (CN-26 と同じ形) */
export function consoleTurnMessageText(
  msg: ConsoleWaitMessage,
  attachmentPaths: string[] = [],
): string {
  const parts = [msg.action, msg.ref ?? "", msg.text ?? ""].filter((p) => p.length > 0);
  // FIX-63: id を入れ、会話に入ったかを id で確かめる
  const base = `Console から新しい伝言（${msg.id}）：${parts.join(" ")}`;
  if (attachmentPaths.length === 0) return base;
  return `${base}\n添付画像:\n${attachmentPaths.map((p) => `- ${p}`).join("\n")}`;
}

export interface ConsoleDeliverResult {
  /** pick できた伝言の id (pick は1回だけ効くので、二重配達の防止になる) */
  picked: string[];
  /** 手段 (a) の $.session.send で自分のセッションへ届けた伝言の id */
  sent: string[];
  /** 手段 (b) でツールの結果へ添える文 (session.send で届かなかった分) */
  appended: string[];
}

/**
 * 未読の伝言を全部 pick し、そのターンへ届ける。
 * 届け方は (a) $.session.send (自分のセッション宛て。peer の伝言として
 * 実行中のターンの中に届く) を先に試し、届かなければ (b) 呼び出し側で
 * ツールの結果の末尾へ添える文として返す。
 * pick に失敗した伝言 (wake や待ち受けが先に pick した分) は届けない。
 */
export async function deliverPendingConsoleMessages(
  caps: Caps,
  hubUrl: string,
): Promise<ConsoleDeliverResult> {
  const result: ConsoleDeliverResult = { picked: [], sent: [], appended: [] };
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
    // CN-13: ターンの途中で届けた伝言でも、その後の返事には in_reply_to を付ける
    state.pendingConsoleReplyTo = msg.id;
    const attachmentPaths: string[] = [];
    for (const att of msg.attachments ?? []) {
      const saved = await saveConsoleAttachment(caps, hubUrl, att).catch(() => null);
      if (saved) attachmentPaths.push(saved);
    }
    const text = await withBrief(caps, hubUrl, consoleTurnMessageText(msg, attachmentPaths));
    let sent = false;
    if (caps.sessionSend) {
      sent = await caps.sessionSend(text).catch(() => false);
    }
    if (sent) {
      // FIX-63: session.send は届いたかが分からないので、会話に現れなければ見回りで渡し直す
      trackDelivery(msg.id, consoleWakeText(msg, attachmentPaths));
      result.sent.push(msg.id);
    } else {
      // FIX-69: ツールの結果に添えた文は必ず会話に入るので、控えに残さない (渡し直すと二重になる)
      result.appended.push(text);
    }
  }
  return result;
}

/**
 * 手段 (b): ツールの呼び出しの結果の末尾へ伝言の文を添える。
 * 結果の形 (文字列 / { result: 文字列 } / { result: text ブロックの配列 }) に
 * 合わせて足し、形が分からない結果は壊さないようそのまま返す。
 */
export function appendToToolResult<T>(result: T, texts: string[]): T {
  if (texts.length === 0) return result;
  const suffix = texts.join("\n");
  if (typeof result === "string") return `${result}\n${suffix}` as T;
  if (result && typeof result === "object" && "result" in result) {
    const inner = (result as { result?: unknown }).result;
    if (typeof inner === "string") return { ...result, result: `${inner}\n${suffix}` } as T;
    if (Array.isArray(inner)) {
      return { ...result, result: [...inner, { type: "text", text: suffix }] } as T;
    }
    if (inner === undefined) return { ...result, result: suffix } as T;
  }
  return result;
}
