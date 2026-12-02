// FIX-57: wake と待ち受けはターンの合間にしか届かないので、ツールの呼び出しのたびに未読を pick してそのターンへ届ける
import { withBrief } from "./brief.js";
import type { Caps } from "./caps.js";
import { markUnanswered } from "./console-reply-guard.js";
import {
  type ConsoleWaitMessage,
  DELIVERY_CHECK_MESSAGES,
  consoleWakeText,
  deliveryMarkers,
  logDelivery,
  persistPending,
  recordDelivered,
  saveConsoleAttachment,
  trackDelivery,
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
 * 控え (tool_context で渡したが未確認) の発言を、このツールの結果にも載せ直す。
 * 並べて呼んだ道具では結果の context が1つを残して捨てられることがあるため、
 * 会話に入ったと確かめられるまで、後続のツールの結果にも同じ発言を載せる。
 * 会話に目印が現れていれば、ここで delivered を記録して控えから消す (confirmAndRedeliver と同じ判定)。
 * 直近の発言が読めない環境では確かめられないので、捨てられた場合に備えて載せ直す。
 */
async function redeliverTrackedViaToolContext(
  caps: Caps,
  hubUrl: string,
  result: ConsoleDeliverResult,
): Promise<void> {
  const ids = Object.keys(state.pendingDeliveries).filter(
    (id) => state.pendingDeliveries[id]?.via === "tool_context",
  );
  if (ids.length === 0) return;
  const recent = caps.recentMessages
    ? await caps.recentMessages(DELIVERY_CHECK_MESSAGES).catch(() => null)
    : null;
  for (const id of ids) {
    const cur = state.pendingDeliveries[id];
    if (!cur) continue;
    if (
      recent?.some((m) => m.role === "user" && deliveryMarkers(id).some((k) => m.text.includes(k)))
    ) {
      const { [id]: _done, ...rest } = state.pendingDeliveries;
      state.pendingDeliveries = rest;
      await persistPending(caps);
      await recordDelivered(caps, hubUrl, id);
      continue;
    }
    // まだ会話に入っていない (または入ったか確かめられない): この結果にも載せる
    result.appended.push(cur.text);
    state.pendingDeliveries = {
      ...state.pendingDeliveries,
      [id]: { ...cur, lastAt: Date.now() },
    };
    await persistPending(caps);
    // context が捨てられても返事のガードが止められるよう、控え直しでも未返事として残す。
    // 本文の頭は wake の文から取り出す (既に控えてあれば markUnanswered は何もしない)
    const body = cur.text.split("から：")[1]?.split("\n")[0]?.trim() ?? "";
    if (body) markUnanswered([{ id, action: body, ref: null, text: null }]);
    await logDelivery(
      caps,
      `${new Date().toISOString()} ${id} attempt=${cur.attempts} tool_context_redeliver`,
    );
  }
}

/**
 * 未読の人間の発言を全部 pick し、ツールの結果の context に載せる文として返す。
 * context はモデルがツールの結果の直後に必ず読む欄で、結果の形 (Bash の記録など) に左右されない。
 * pick に失敗した発言 (wake や待ち受けが先に pick した分) は届けない。
 * 載せただけでは会話に入ったとは限らない (並べて呼んだ道具の context は捨てられることがある) ので、
 * 載せた時点では delivered を記録せず、控え (state.pendingDeliveries) に入れる。
 * delivered は confirmAndRedeliver (と上の載せ直し) が会話に目印が現れたのを確かめてから記録し、
 * 現れなければ次のツールの結果か [qt-wake] で渡し直す
 */
export async function deliverPendingConsoleMessages(
  caps: Caps,
  hubUrl: string,
): Promise<ConsoleDeliverResult> {
  const result: ConsoleDeliverResult = { picked: [], appended: [] };
  // 先に、前回までの控えを確認・載せ直しする (新しく pick した分はこの呼び出しで既に載せるため対象外)
  await redeliverTrackedViaToolContext(caps, hubUrl, result);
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
    // pick した時点で未返事として控える。context が捨てられて Conductor が読まなくても、
    // 次のツールの呼び出しはガードが止め、止めた理由の文に発言の本文が出る
    markUnanswered([msg]);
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
    // delivered はまだ記録しない。渡し直せるよう、[qt-wake] の文で控えに入れる
    trackDelivery(
      msg.id,
      await withBrief(caps, hubUrl, consoleWakeText(msg, attachmentPaths)),
      Date.now(),
      "tool_context",
    );
    await persistPending(caps);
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
