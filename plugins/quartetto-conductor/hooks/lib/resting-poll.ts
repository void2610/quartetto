// Muse の status は1回70〜80秒かかり1本ずつしか動けないので、休んでいる Worker まで毎回引くと Conductor の呼び出しが後ろで時間切れになる
import { awaitingReaction } from "./lease-motion.js";
import { state } from "./state.js";

const RESTING_STATES = new Set(["finished", "needs_input"]);

/** status を引くのが遅い実行先の kind。ほかの kind は休みから自分で動き出すことがあるので毎回引く */
const SLOW_STATUS_KINDS = new Set(["muse"]);

/** この見回りで status を引かずに済ませるか。記録した状態が休みなら、送った後に Worker が動いたのを見るまでは毎回引き、それ以外は引かない */
export function skipRestingPoll(leaseId: string, kind: string | undefined): boolean {
  if (!kind || !SLOW_STATUS_KINDS.has(kind)) return false;
  const cached = state.execStatusCache[leaseId];
  const recorded = cached?.state;
  if (!recorded || !RESTING_STATES.has(recorded)) return false;
  if (cached.approvalWaiting) return false;
  if (cached.epoch !== undefined && cached.epoch < (state.leaseEpoch[leaseId] ?? 0)) return false;
  const polledAt = state.restingPolledAt[leaseId];
  if (!polledAt) return false;
  return !awaitingReaction(leaseId);
}

/** status を引いた時刻を残す */
export function noteRestingPoll(leaseId: string, now: Date): void {
  state.restingPolledAt = { ...state.restingPolledAt, [leaseId]: now.toISOString() };
}
