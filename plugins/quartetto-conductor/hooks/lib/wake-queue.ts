// 起こす文を作って渡すのは flush だけ。見つけた側は enqueue するだけ (docs/design/conductor-wake.md 2 節)
import { briefLines, briefRecord } from "./brief.js";
import type { Caps } from "./caps.js";
import { state } from "./state.js";
import { confirmWake, finishDelivery, recordWake } from "./wake-delivery.js";
import { composeWakeText, currentBrief } from "./wake-message.js";
import { isMidTurn, isUsageLimited, markHandled, nextFlushAt, wq } from "./wake-pending.js";
import { applyRecheck, recheckVerdicts } from "./wake-recheck.js";
import { persistWakeQueue } from "./wake-storage.js";
export type {
  WakeCategory,
  WakeEvent,
  WakeInflight,
  WakeQueueState,
  WakeRecheck,
} from "./state.js";
export { emptyWakeQueue } from "./state.js";
export {
  HUMAN_GATHER_MS,
  ATTENTION_GATHER_MS,
  WAKE_MIN_INTERVAL_MS,
  WAKE_REDELIVER_MS,
  WAKE_MAX_ATTEMPTS,
  INFO_STALE_MS,
  BRIEF_CACHE_MS,
  WAKE_CHECK_MESSAGES,
  MID_TURN_WINDOW_MS,
  TOKENS_PER_WAKE,
  WAKE_QUEUE_FILE,
  wakeMarker,
  isMidTurn,
  isUsageLimited,
  type EnqueueInput,
  messageIdsOf,
  enqueue,
  forgetSeen,
  hasSeen,
  dropQueuedWorkerState,
  nextFlushAt,
} from "./wake-pending.js";
export { homeDir, persistWakeQueue, restoreWakeQueue } from "./wake-storage.js";
export { confirmWake, confirmByReply, carryHumanForToolContext } from "./wake-delivery.js";
export { composeWakeText, resetBriefCache } from "./wake-message.js";

/** 起動し直しの文を送り出し直前に作り直す関数。wake.ts が登録する */
export type RestartTextRefresher = (caps: Caps, hubUrl: string) => Promise<string | null>;

let restartRefresher: RestartTextRefresher | null = null;

export function registerRestartRefresher(fn: RestartTextRefresher | null): void {
  restartRefresher = fn;
}

export interface FlushOptions {
  now?: number;
  /** 何が送り出しを促したか (wake.log の trigger) */
  trigger?: string;
}

export interface FlushResult {
  sent: boolean;
  seq?: number;
  text?: string;
  /** 送らなかった理由 */
  reason?: string;
}

let flushing = false;

/** 控えを1回の起こしにまとめて送る。送れない様子 (2.7 節) なら控えに残す */
export async function flushWake(
  caps: Caps,
  hubUrl: string,
  options: FlushOptions = {},
): Promise<FlushResult> {
  if (caps.runtime === "session" && state.inboxUntil <= Date.now())
    return { sent: false, reason: "reader_expired" };
  if (flushing) return { sent: false, reason: "flushing" };
  flushing = true;
  try {
    await confirmWake(caps, hubUrl, options.now ?? Date.now()).catch(() => undefined);
    return await flushOnce(caps, hubUrl, options);
  } finally {
    flushing = false;
  }
}

async function flushOnce(caps: Caps, hubUrl: string, options: FlushOptions): Promise<FlushResult> {
  const now = options.now ?? Date.now();
  const q = wq();
  if (q.inflight) return { sent: false, reason: "inflight" };
  if (isUsageLimited(now)) {
    if (q.items.some((e) => e.category !== "info")) q.heldByLimit = true;
    await persistWakeQueue(caps);
    return { sent: false, reason: "usage_limited" };
  }
  if (isMidTurn(now)) return { sent: false, reason: "mid_turn" };
  if (state.compacting) return { sent: false, reason: "compacting" };
  const due = nextFlushAt(now);
  if (due === null || due > now) return { sent: false, reason: "not_due" };

  if (restartRefresher && q.items.some((e) => e.refresh === "restart")) {
    const fresh = await restartRefresher(caps, hubUrl).catch(() => null);
    if (fresh) {
      q.items = q.items.map((e) => (e.refresh === "restart" ? { ...e, text: fresh } : e));
    }
  }
  const brief = await currentBrief(
    caps,
    hubUrl,
    now,
    q.items.some((e) => e.kind === "restart"),
  );
  // 確かめの間に控えへ入った項目を失わないよう、判定は確かめ終えた時点の控えに当てる
  const verdicts = await recheckVerdicts(q.items, { caps, hubUrl, brief });
  const snapshot = q.items;
  const events = applyRecheck(snapshot, verdicts);
  const kept = new Set(events.map((e) => e.key));
  const dismissed = snapshot.filter((e) => !kept.has(e.key));
  q.items = events;
  await finishDelivery(caps, hubUrl, dismissed, "dismissed");
  // 送信を待つ間に届いた通知を次の配信に残す。
  const remaining = () => q.items.filter((e) => !events.includes(e));
  if (!events.some((e) => e.category !== "info") && !q.heldByLimit) {
    await persistWakeQueue(caps);
    return { sent: false, reason: "only_info" };
  }
  const full = q.fullBriefNext;
  const section = brief ? briefLines(q.lastBrief, brief, full) : [];
  const limitLifted = q.heldByLimit;
  const seq = q.seq + 1;
  const text = composeWakeText(seq, events, section, now, { limitLifted, briefFull: full });
  const hasHuman = events.some((e) => e.category === "human");
  const trigger =
    options.trigger ??
    (limitLifted
      ? "limit_lifted"
      : events.some((e) => e.kind === "restart")
        ? "restart"
        : events.some((e) => e.kind === "compact")
          ? "compact"
          : hasHuman
            ? "human"
            : "attention");

  const dropOf = (result: unknown): string | null =>
    result && typeof result === "object" && "drop" in result
      ? String((result as { drop: unknown }).drop)
      : null;
  let asUser = false;
  let drop = dropOf(await caps.promptSubmit(text).catch((e: unknown) => ({ drop: String(e) })));
  // FIX-69: 人間がアプリで止めたセッションは mod の通知を落とす。人間の発言があるときだけ人間の言葉として渡す
  if (drop && /stopped/i.test(drop)) {
    if (!hasHuman || !caps.promptSubmitAsUser) {
      q.stopped = true;
      await persistWakeQueue(caps);
      return { sent: false, reason: "stopped" };
    }
    asUser = true;
    drop = dropOf(await caps.promptSubmitAsUser(text).catch((e: unknown) => ({ drop: String(e) })));
  }
  if (drop) {
    await persistWakeQueue(caps);
    return { sent: false, reason: `drop: ${drop}` };
  }
  q.seq = seq;
  q.items = remaining();
  markHandled(events, now);
  q.lastWakeAt = now;
  q.heldByLimit = false;
  q.stopped = false;
  q.fullBriefNext = false;
  if (brief) q.lastBrief = briefRecord(brief);
  // 目印を確かめられない環境では送りかけを持たない (持つと次の起こしが永久に止まる)
  q.inflight = caps.recentMessages
    ? { seq, text, events, attempts: 1, lastAt: now, ...(asUser ? { asUser } : {}) }
    : null;
  if (!q.inflight) await finishDelivery(caps, hubUrl, events);
  await persistWakeQueue(caps);
  await recordWake(caps, hubUrl, {
    at: now,
    seq,
    trigger,
    route: "submit",
    events,
    chars: text.length,
  });
  return { sent: true, seq, text };
}

let armedAt: number | null = null;

/** テスト用 */
export function resetFlushTimer(): void {
  armedAt = null;
  flushing = false;
}

/** 次に送るべき時刻に送り出しを予約する。clock.sleep が無い環境では見回りの flush に任せる */
export function armFlush(caps: Caps, hubUrl: string, now: number = Date.now()): void {
  if (caps.runtime === "session" && state.inboxUntil <= Date.now()) return;
  const due = nextFlushAt(now);
  if (due === null || !caps.clockSleep) return;
  if (armedAt !== null && armedAt <= due) return;
  armedAt = due;
  const wait = Math.max(0, due - now);
  void (async () => {
    await caps.clockSleep?.(wait).catch(() => undefined);
    if (armedAt === due) armedAt = null;
    await flushWake(caps, hubUrl).catch(() => undefined);
    armFlush(caps, hubUrl);
  })();
}
