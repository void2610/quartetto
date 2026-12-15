import type { Caps } from "./caps.js";
import { rememberReceipts } from "./inbox-receipts.js";
import { type WakeEvent, type WakeQueueState, runtimeFile } from "./state.js";
import {
  SEEN_LIMIT,
  WAKE_CHECK_MESSAGES,
  WAKE_QUEUE_FILE,
  messageIdsOf,
  rankMax,
  wakeMarker,
  wq,
} from "./wake-pending.js";

export async function homeDir(caps: Caps): Promise<string> {
  if (typeof caps.processRun !== "function") return "";
  const r = await caps.processRun(["printenv", "HOME"]).catch(() => null);
  return r && r.exitCode === 0 ? r.stdout.trim() : "";
}

let persistChain: Promise<void> = Promise.resolve();

let persistVersion = 0;

let persistedVersion = 0;

// 通信と配信が並行しても古い状態で上書きしない。
export async function persistWakeQueue(caps: Caps): Promise<void> {
  if (caps.runtime === "monitor" || typeof caps.fsWrite !== "function") return;
  const { items, seq, lastWakeAt, inflight, seen, lastBrief, heldByLimit, stopped } = wq();
  const snapshot = JSON.stringify({
    primaryWaits: wq().primaryWaits,
    pendingReceipts: wq().pendingReceipts,
    pendingUsageNotice: wq().pendingUsageNotice,
    items,
    seq,
    lastWakeAt,
    inflight,
    seen,
    lastBrief,
    heldByLimit,
    stopped,
  });
  const version = ++persistVersion;
  const write = persistChain.then(async () => {
    if (version <= persistedVersion) return;
    const home = await homeDir(caps);
    if (!home) return;
    await caps.fsWrite?.(runtimeFile(home, WAKE_QUEUE_FILE), snapshot).catch(() => undefined);
    persistedVersion = version;
  });
  persistChain = write.catch(() => undefined);
  await write;
}

/** 同じ key の出来事を1件に統合する (復元で送りかけ・控え・現在の控えが重なっても二重にしない) */
function mergeWakeEvents(events: WakeEvent[]): WakeEvent[] {
  const byKey = new Map<string, WakeEvent>();
  for (const e of events) {
    const prev = byKey.get(e.key);
    if (!prev) {
      byKey.set(e.key, e);
      continue;
    }
    const newer = e.lastAt >= prev.lastAt ? e : prev;
    const ids = [...new Set([...messageIdsOf(prev), ...messageIdsOf(e)])];
    const receipts = [...new Set([...(prev.receipts ?? []), ...(e.receipts ?? [])])];
    byKey.set(e.key, {
      ...newer,
      ...(receipts.length ? { receipts } : {}),
      count: Math.max(prev.count, e.count),
      firstAt: Math.min(prev.firstAt, e.firstAt),
      lastAt: Math.max(prev.lastAt, e.lastAt),
      category: rankMax(prev.category, e.category),
      ...(ids.length > 0 ? { messageId: ids[ids.length - 1], messageIds: ids } : {}),
    });
  }
  return [...byKey.values()];
}

// 会話に届いた記録があれば、本文の再配信を避けて受領確認だけを再送する。
export async function restoreWakeQueue(caps: Caps): Promise<number> {
  if (typeof caps.fsRead !== "function") return 0;
  const home = await homeDir(caps);
  if (!home) return 0;
  try {
    const saved = JSON.parse(
      await caps.fsRead(runtimeFile(home, WAKE_QUEUE_FILE)),
    ) as Partial<WakeQueueState>;
    const q = wq();
    q.pendingReceipts = [...(saved.pendingReceipts ?? []), ...(q.pendingReceipts ?? [])];
    let back = saved.inflight?.events ?? [];
    if (back.length > 0 && saved.inflight && caps.recentMessages) {
      const recent = await caps.recentMessages(WAKE_CHECK_MESSAGES).catch(() => []);
      if (
        recent.some(
          (m) => m.role === "user" && m.text.includes(wakeMarker(saved.inflight?.seq ?? -1)),
        )
      ) {
        rememberReceipts(back, "delivered");
        back = [];
      }
    }
    q.items = mergeWakeEvents([...back, ...(saved.items ?? []), ...q.items]);
    q.pendingUsageNotice ??= saved.pendingUsageNotice ?? null;
    if (saved.primaryWaits) q.primaryWaits = { ...saved.primaryWaits, ...q.primaryWaits };
    q.seq = Math.max(q.seq, saved.seq ?? 0);
    q.lastWakeAt = Math.max(q.lastWakeAt, saved.lastWakeAt ?? 0);
    q.seen = [...new Set([...(saved.seen ?? []), ...q.seen])].slice(-SEEN_LIMIT);
    q.lastBrief = saved.lastBrief ?? q.lastBrief;
    q.heldByLimit = saved.heldByLimit ?? q.heldByLimit;
    q.fullBriefNext = true;
    await persistWakeQueue(caps);
    return q.items.length;
  } catch {
    return 0;
  }
}
