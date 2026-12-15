import { noteHandled } from "./lease-motion.js";
import { type WakeCategory, type WakeEvent, type WakeQueueState, state } from "./state.js";

/** 人間の発言を集める時間。連続した発言と go の連打を1回にまとめるが、数秒に抑えて返事を遅らせない */
export const HUMAN_GATHER_MS = 5_000;

export const ATTENTION_GATHER_MS = 30_000;

export const WAKE_MIN_INTERVAL_MS = 5 * 60_000;

/** 送りかけの目印がこの時間会話に出なければ同じ連番で送り直す */
export const WAKE_REDELIVER_MS = 60_000;

export const WAKE_MAX_ATTEMPTS = 5;

/** これより古いお知らせは本文を出さず数だけにする */
export const INFO_STALE_MS = 2 * 60 * 60_000;

/** まとめを使い回す時間 (gh・git を毎回呼ばない) */
export const BRIEF_CACHE_MS = 30_000;

/** 確かめに読む直近の発言の数 */
export const WAKE_CHECK_MESSAGES = 40;

/** ターンがこの長さを超えたら、終わりの知らせを取り逃がしたものとして途中でないとみなす */
export const MID_TURN_WINDOW_MS = 30 * 60_000;

/** 1回あたりに Conductor が読み直す文脈の推定 (トークン)。Console の統計の推定に使う */
export const TOKENS_PER_WAKE = 420_000;

export const SEEN_LIMIT = 500;

export const WAKE_QUEUE_FILE = "wake-queue.json";

export function wq(): WakeQueueState {
  return state.wakeQueue;
}

/** 目印。会話にこれが出たら、その連番の文は届いた */
export function wakeMarker(seq: number): string {
  return `[qt-wake] #${seq} `;
}

/** ターンの途中に $.prompt.submit で渡した文はターンが終わるまで届かない (古い文がたまる) */
export function isMidTurn(now: number = Date.now()): boolean {
  if (!state.conductorWorking) return false;
  const started = state.turnStartedAt ? Date.parse(state.turnStartedAt) : Number.NaN;
  return !Number.isFinite(started) || now - started < MID_TURN_WINDOW_MS;
}

/** 届いた起こしに載った lease を、Conductor が処理中として残す */
export function markHandled(events: WakeEvent[], now: number): void {
  for (const e of events) {
    if (e.kind === "worker") noteHandled(e.ref.replace(/#still$/, ""), new Date(now));
  }
}

export function isUsageLimited(now: number): boolean {
  const until = state.conductorUsageLimitUntil;
  return until !== null && Date.parse(until) > now;
}

export interface EnqueueInput {
  kind: string;
  ref: string;
  action: string;
  category: WakeCategory;
  text: string;
  /** 二度起こさないための鍵。既に見たものなら入れない */
  dedupe?: string;
  messageId?: string;
  recheck?: WakeEvent["recheck"];
  refresh?: WakeEvent["refresh"];
  /** 同じ kind・ref の別の action を消して新しい方だけ残す (Worker・PR の状態) */
  replaceRef?: boolean;
  receipt?: number;
  count?: number;
  firstAt?: number;
}

/** 出来事がまとめている発言の id すべて */
export function messageIdsOf(e: WakeEvent): string[] {
  return e.messageIds ?? (e.messageId ? [e.messageId] : []);
}

/** 出来事を控えに入れる。入れたら true (既に見た鍵なら false) */
export function enqueue(input: EnqueueInput, now: number = Date.now()): boolean {
  const q = wq();
  if (input.dedupe) {
    if (q.seen.includes(input.dedupe)) return false;
    q.seen = [...q.seen, input.dedupe].slice(-SEEN_LIMIT);
  }
  const key = `${input.kind}:${input.ref}:${input.action}`;
  let items = q.items;
  if (input.replaceRef) {
    items = items.filter(
      (e) => !(e.kind === input.kind && e.ref === input.ref && e.action !== input.action),
    );
  }
  const found = items.find((e) => e.key === key);
  if (found) {
    items = items.map((e) =>
      e.key === key
        ? {
            ...e,
            count: e.count + (input.count ?? 1),
            ...(input.receipt ? { receipts: [...(e.receipts ?? []), input.receipt] } : {}),
            ...(input.replaceRef ? { replaceRef: true } : {}),
            lastAt: now,
            text: input.text,
            category: rankMax(e.category, input.category),
            recheck: input.recheck ?? e.recheck,
            refresh: input.refresh ?? e.refresh,
            ...(input.messageId
              ? {
                  messageId: input.messageId,
                  carriedSeqs: undefined,
                  messageIds: [...new Set([...messageIdsOf(e), input.messageId])],
                }
              : {}),
          }
        : e,
    );
  } else {
    items = [
      ...items,
      {
        key,
        kind: input.kind,
        ref: input.ref,
        action: input.action,
        category: input.category,
        text: input.text,
        count: input.count ?? 1,
        ...(input.receipt ? { receipts: [input.receipt] } : {}),
        ...(input.replaceRef ? { replaceRef: true } : {}),
        firstAt: input.firstAt ?? now,
        lastAt: now,
        ...(input.messageId ? { messageId: input.messageId } : {}),
        ...(input.recheck ? { recheck: input.recheck } : {}),
        ...(input.refresh ? { refresh: input.refresh } : {}),
      },
    ];
  }
  q.items = items;
  if (input.category === "human") q.stopped = false;
  return true;
}

const CATEGORY_RANK: Record<WakeCategory, number> = { info: 0, attention: 1, human: 2 };

export function rankMax(a: WakeCategory, b: WakeCategory): WakeCategory {
  return CATEGORY_RANK[a] >= CATEGORY_RANK[b] ? a : b;
}

/** 二度起こさない鍵を prefix ごと忘れる (Worker の状態が別へ変わったら、同じ状態への再訪を起こせるように) */
export function forgetSeen(prefix: string): void {
  const q = wq();
  q.seen = q.seen.filter((k) => !k.startsWith(prefix));
}

export function hasSeen(key: string): boolean {
  return wq().seen.includes(key);
}

/** 控えにあるその lease の Worker 状態の出来事を消す (いまの状態が作業中なら古い注意を残さない) */
export function dropQueuedWorkerState(lease: string): void {
  const q = wq();
  q.items = q.items.filter((e) => !(e.kind === "worker" && e.ref === lease));
}

/** 次に送るべき時刻 (ms)。送るものが無ければ null */
export function nextFlushAt(now: number): number | null {
  const q = wq();
  if (q.inflight) return null;
  if (isUsageLimited(now)) return null;
  const pending = q.items.filter((e) => e.category !== "info");
  const human = pending.filter((e) => e.category === "human");
  if (human.length > 0) return Math.min(...human.map((e) => e.firstAt)) + HUMAN_GATHER_MS;
  if (q.stopped) return null;
  if (q.heldByLimit && q.items.length > 0) return now;
  const attention = pending.filter((e) => e.category === "attention");
  if (attention.length === 0) return null;
  if (attention.some((e) => e.kind === "restart" || e.kind === "compact")) return now;
  const gathered = Math.min(...attention.map((e) => e.firstAt)) + ATTENTION_GATHER_MS;
  return Math.max(gathered, q.lastWakeAt + WAKE_MIN_INTERVAL_MS);
}
