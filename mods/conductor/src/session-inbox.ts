import type { InboxItem } from "@quartetto/core/pure/conductor-inbox";
import type { Caps } from "./caps.js";
import { hubPost } from "./hub-client.js";
import { resetIdleStopBounce } from "./idle-stop.js";
import { sendReceipts } from "./inbox-receipts.js";
import { humanEventText, saveConsoleAttachment } from "./session-message.js";
import { state } from "./state.js";
import { consoleUtterance, recordUtteranceAsync } from "./utterances.js";
import { enqueue, wq } from "./wake-pending.js";
import { persistWakeQueue } from "./wake-storage.js";

function queued(seq: number) {
  const q = wq();
  return (
    q.pendingReceipts?.some((r) => r.seq === seq) ||
    q.items.some((e) => e.receipts?.includes(seq)) ||
    q.inflight?.events.some((e) => e.receipts?.includes(seq))
  );
}

async function ingest(caps: Caps, hubUrl: string, item: InboxItem) {
  const { seq } = item;
  if (queued(seq)) return;
  if ("notice" in item) {
    const n = item.notice;
    enqueue({ ...n, receipt: seq, count: n.count, firstAt: n.firstAt }, n.lastAt);
    return;
  }
  const { message: msg, note } = item;
  const at = Date.parse(msg.created_at);
  if (msg.action === "check") {
    enqueue(
      {
        kind: "mod",
        ref: msg.id,
        action: "check",
        category: "info",
        text: note ?? "現状を返信しました",
        receipt: seq,
      },
      at,
    );
    return;
  }
  const paths: string[] = [];
  for (const att of msg.attachments) {
    const path = await saveConsoleAttachment(caps, hubUrl, att).catch(() => null);
    if (path) paths.push(path);
  }
  const text = humanEventText(msg, paths);
  const missing = paths.length < msg.attachments.length ? "\n  取得できなかった添付があります" : "";
  const added = enqueue(
    {
      kind: "human",
      ref: msg.ref && msg.action !== "note" ? msg.ref : msg.id,
      action: msg.action,
      category: "human",
      messageId: msg.id,
      receipt: seq,
      text: text + missing + (note ? `\n  ${note}` : ""),
    },
    at,
  );
  if (!added) return;
  state.pendingConsoleReplyTo = msg.id;
  resetIdleStopBounce();
  const utterance = consoleUtterance(msg);
  if (utterance)
    recordUtteranceAsync(
      caps.fetch,
      caps.modelComplete,
      caps.utteranceModel?.() ?? "haiku",
      hubUrl,
      utterance,
    );
  return msg.id;
}

let reading: Promise<string[]> | undefined;
let requested = false;

async function read(caps: Caps, hubUrl: string) {
  const owner = state.sessionId;
  if (!owner) throw new Error("配信先のセッションを確認できません");
  const picked: string[] = [];
  do {
    requested = false;
    const first = state.inboxUntil <= Date.now();
    let after = first ? 0 : state.inboxAfter;
    let until = 0;
    const items: InboxItem[] = [];
    for (;;) {
      const started = Date.now();
      const result = (await hubPost(caps.fetch, hubUrl, "/v1/conductor/inbox/receive", {
        owner,
        after: after || undefined,
      })) as { items: InboxItem[]; more: boolean; remaining_seconds?: number };
      if (owner !== state.sessionId) return picked;
      until = started + Math.max(0, (result.remaining_seconds ?? 90) - 10) * 1000;
      items.push(...result.items);
      after = result.items.at(-1)?.seq ?? after;
      if (!result.more || !result.items.length) break;
    }
    // 別の端末で確認済みの通知は、ローカルの復元や担当の取り直しで再送しない。
    if (first) {
      const live = new Set(items.map((item) => item.seq));
      const q = wq();
      q.items = q.items.filter(
        (event) => !event.receipts?.length || event.receipts.every((seq) => live.has(seq)),
      );
      if (
        q.inflight?.events.every(
          (event) => event.receipts?.length && event.receipts.every((seq) => !live.has(seq)),
        )
      )
        q.inflight = null;
    }
    for (const item of items) {
      if (owner !== state.sessionId || until <= Date.now()) return picked;
      const id = await ingest(caps, hubUrl, item);
      if (id) picked.push(id);
    }
    if (first) {
      const pending = wq().items.filter((event) => event.category === "human" && event.messageId);
      state.pendingConsoleReplyTo = pending.at(-1)?.messageId ?? state.pendingConsoleReplyTo;
    }
    state.inboxAfter = after;
    state.inboxUntil = until;
    if (first || items.length) await persistWakeQueue(caps);
    await sendReceipts(caps, hubUrl).catch(() => undefined);
  } while (requested);
  return picked;
}

// 同じ通知が WebSocket とツール完了の両方から届いても分類と添付保存を一度に限る。
export function receiveInbox(caps: Caps, hubUrl: string) {
  requested = true;
  reading ??= read(caps, hubUrl).finally(() => {
    reading = undefined;
  });
  return reading;
}
