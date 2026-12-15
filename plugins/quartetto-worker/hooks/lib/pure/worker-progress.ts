import { activityLine } from "./console-types.js";

export interface LeaseActivity {
  activity_text: string | null;
  last_activity_at: string | null;
}

/**
 * status から Hub へ送る「いまの作業の1行・最後の動き」を決める。
 * - 作業の1行: working のときだけ note から作る (Muse はスレッドの最後の発言、claude-local は最新の発言)。
 *   note が無いときは前回の1行を保つ (消さない)。
 * - 最後の動き: アダプターが last_activity_at を返せばそれ。無くて1行が変わったら、いま変わったとみなす。
 *   muse の停滞検知が持つ since (中身が変わらなくなった時刻) があればそれを優先する。
 */
export function leaseActivityFor(
  status: { state: string; note?: string; last_activity_at?: string },
  prev: { activityText?: string; lastActivityAt?: string } | undefined,
  now: Date,
  stallSince?: string,
): LeaseActivity {
  const line = status.state === "working" ? activityLine(status.note) : null;
  const activity_text = line ?? prev?.activityText ?? null;
  let last_activity_at: string | null = status.last_activity_at ?? stallSince ?? null;
  if (!last_activity_at && line && line !== prev?.activityText) {
    last_activity_at = now.toISOString();
  }
  if (!last_activity_at) last_activity_at = prev?.lastActivityAt ?? null;
  return { activity_text, last_activity_at };
}
