export const USAGE_FAILURES = [
  "timeout",
  "unauthenticated",
  "command_failed",
  "invalid_response",
  "configuration",
  "unavailable",
] as const;
export type UsageFailure = (typeof USAGE_FAILURES)[number];

/** 1つの窓。kind は five_hour / seven_day (ゲートウェイでは spend_limit もありうる) */
export interface UsageWindow {
  kind: string;
  /** 0〜100 の使用率 */
  percent_used: number;
  /** 窓が戻る時刻 (ISO 8601)。分からなければ null */
  resets_at: string | null;
  /** 残量の文 (追加トークンのような、戻り時刻でなく残りで数える枠)。無ければ null */
  remaining?: string | null;
}

/** 水準は各契約で共通。 */
export type UsageLevel = "ok" | "save" | "stop";

export const USAGE_REPORT_EVERY_MS = 15 * 60_000;

export interface PoolUsage {
  windows: UsageWindow[];
  level: UsageLevel;
  measured_at: string;
  /** この使用量の水準で mod が pool を止めたか (戻ったときに mod が外す) */
  paused_by_usage?: boolean;
}

/** 窓ごとの節約・停止の境目 (%)。週の窓は戻るまで長いので早めに節約する */
export const USAGE_THRESHOLDS: Record<string, { save: number; stop: number }> = {
  five_hour: { save: 80, stop: 95 },
  seven_day: { save: 85, stop: 97 },
  // 追加トークンは残量そのもの。ほぼ使い切ったときだけ止める水準にする
  extra_tokens: { save: 90, stop: 100 },
};
const DEFAULT_THRESHOLD = { save: 85, stop: 97 };

function thresholdOf(kind: string): { save: number; stop: number } {
  return USAGE_THRESHOLDS[kind] ?? DEFAULT_THRESHOLD;
}

/** 使用率を 0〜100 に収めた値。どの画面でも同じ読み方をする */
export function usagePercentOf(w: UsageWindow): number {
  return Math.min(100, Math.max(0, w.percent_used));
}

/** 1つの窓の水準 */
export function windowLevelOf(w: UsageWindow): UsageLevel {
  const t = thresholdOf(w.kind);
  if (w.percent_used >= t.stop) return "stop";
  if (w.percent_used >= t.save) return "save";
  return "ok";
}

/** 週間分を使い切ると追加トークンを消費するため、現在使う分だけを水準に反映する。 */
export function usageLevelOf(windows: readonly UsageWindow[]): UsageLevel {
  const weekly = windows.find((w) => w.kind === "seven_day");
  const extra = windows.find((w) => w.kind === "extra_tokens");
  const inactive = weekly && extra ? (weekly.percent_used >= 100 ? weekly : extra) : undefined;
  const levels = windows.filter((w) => w !== inactive).map(windowLevelOf);
  if (levels.includes("stop")) return "stop";
  return levels.includes("save") ? "save" : "ok";
}

export function usageAvailability(
  usage: PoolUsage,
  now: number,
): "available" | "extra" | "exhausted" {
  // リセット時刻のない測定値で、報告の途絶えた契約を永久に除外しない。
  const full = (w: UsageWindow) =>
    w.percent_used >= 100 &&
    (w.resets_at
      ? Date.parse(w.resets_at) > now
      : Date.parse(usage.measured_at) + 2 * USAGE_REPORT_EVERY_MS > now);
  const extra = usage.windows.find((w) => w.kind === "extra_tokens");
  if (!extra) return usage.windows.some(full) ? "exhausted" : "available";
  if (usage.windows.some((w) => w.kind !== "seven_day" && w.kind !== "extra_tokens" && full(w)))
    return "exhausted";
  // 週間分と追加分は互いに補えるので、片方を使い切ってももう一方が使える。
  const weekly = usage.windows.find((w) => w.kind === "seven_day");
  if (weekly && !full(weekly)) return "available";
  return full(extra) ? "exhausted" : weekly ? "extra" : "available";
}

/** 止める水準に達した窓が戻る時刻のうち最も遅いもの (pool をそこまで止める) */
export function stopUntilOf(windows: readonly UsageWindow[]): string | null {
  let until: string | null = null;
  for (const w of windows) {
    if (w.percent_used < thresholdOf(w.kind).stop || !w.resets_at) continue;
    if (until === null || Date.parse(w.resets_at) > Date.parse(until)) until = w.resets_at;
  }
  return until;
}
