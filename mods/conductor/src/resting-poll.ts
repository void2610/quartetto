// Muse の status は1回70〜80秒かかり1本ずつしか動けないので、休んでいる Worker まで毎回引くと Conductor の呼び出しが後ろで時間切れになる
import { state } from "./state.js";

/** 休んでいる Worker の status を引き直す間隔 */
export const RESTING_POLL_MS = 10 * 60_000;

const RESTING_STATES = new Set(["finished", "needs_input"]);

/** status を引くのが遅い実行先の kind。ほかの kind は休みから自分で動き出すことがあるので毎回引く */
const SLOW_STATUS_KINDS = new Set(["muse"]);

/** この見回りで status を引かずに済ませるか。記録した状態が休みで、前に引いてから間隔が経っていなければ済ませる */
export function skipRestingPoll(leaseId: string, kind: string | undefined, now: Date): boolean {
  if (!kind || !SLOW_STATUS_KINDS.has(kind)) return false;
  const recorded = state.execStatusCache[leaseId]?.state;
  if (!recorded || !RESTING_STATES.has(recorded)) return false;
  const polledAt = state.restingPolledAt[leaseId];
  if (!polledAt) return false;
  return now.getTime() - Date.parse(polledAt) < RESTING_POLL_MS;
}

/** status を引いた時刻を残す */
export function noteRestingPoll(leaseId: string, now: Date): void {
  state.restingPolledAt = { ...state.restingPolledAt, [leaseId]: now.toISOString() };
}

/** Worker へ送ったら、次の見回りで必ず引き直す */
export function forgetRestingPoll(leaseId: string): void {
  if (!state.restingPolledAt[leaseId]) return;
  const rest = { ...state.restingPolledAt };
  delete rest[leaseId];
  state.restingPolledAt = rest;
}
