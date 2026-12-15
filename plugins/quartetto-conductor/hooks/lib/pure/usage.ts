import { AGENT_CATALOG } from "./agent-catalog.js";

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

/** 水準は各契約で共通。作業を止めるかどうかは Conductor が決める。 */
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

/** 使用率を 0〜100 に収めた値。リソース画面とサイドバーで同じ読み方をする */
export function usagePercentOf(w: UsageWindow): number {
  return Math.min(100, Math.max(0, w.percent_used));
}

/** 残りの % (100 から使用率を引いたもの)。サイドバーの帯と数字はこれで出す */
export function remainingPercentOf(w: UsageWindow): number {
  return 100 - usagePercentOf(w);
}

export const CLAUDE_USAGE_POOL_ID = AGENT_CATALOG.claude.usage.poolId;

/**
 * pools から Claude の契約枠の使用量を id だけで取り出す。見つからなければ null。
 * リソース画面が PoolUsageMeters で出すのと同じ pool.usage を返す
 */
export function claudePoolUsageOf(
  pools: readonly { id: string; usage?: PoolUsage | null }[],
): PoolUsage | null {
  const found = pools.find((p) => p.id === CLAUDE_USAGE_POOL_ID && p.usage);
  return found?.usage ?? null;
}

/** サイドバーに出す窓 (5時間・1週間の順)。それ以外の窓は出さない */
export function sidebarUsageWindows(usage: PoolUsage): UsageWindow[] {
  const order = ["five_hour", "seven_day"];
  return order.flatMap((kind) => {
    const found = usage.windows.find((w) => w.kind === kind);
    return found ? [found] : [];
  });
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

/** 100% に達した窓 (5時間・1週間) が戻る時刻のうち最も遅いもの。無ければ null */
export function usageLimitUntilOf(windows: readonly UsageWindow[]): string | null {
  let until: string | null = null;
  for (const w of windows) {
    if (w.kind !== "five_hour" && w.kind !== "seven_day") continue;
    if (w.percent_used < 100 || !w.resets_at) continue;
    if (until === null || Date.parse(w.resets_at) > Date.parse(until)) until = w.resets_at;
  }
  return until;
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

export function usageWindowLabel(kind: string): string {
  if (kind === "five_hour") return "5時間";
  if (kind === "seven_day") return "1週間";
  if (kind === "primary") return "第1枠";
  if (kind === "secondary") return "第2枠";
  if (/^minutes_\d+$/.test(kind)) {
    const minutes = Number(kind.slice("minutes_".length));
    if (minutes % 1440 === 0) return `${minutes / 1440}日`;
    return minutes % 60 === 0 ? `${minutes / 60}時間` : `${minutes}分`;
  }
  if (kind === "spend_limit") return "利用額";
  if (kind === "extra_tokens") return "追加トークン";
  return kind;
}

/** 戻るまでの時間を「n分後」「h時間m分後」「n日h時間後」で出す */
export function resetsInLabel(resetsAt: string | null, now: Date): string | null {
  if (!resetsAt) return null;
  const ms = Date.parse(resetsAt) - now.getTime();
  if (!Number.isFinite(ms)) return null;
  if (ms <= 0) return "まもなく";
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `${minutes}分後`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}時間${minutes % 60}分後`;
  return `${Math.floor(hours / 24)}日${hours % 24}時間後`;
}

/** 戻るまでの時間を「45m」「3h49m」「4d15h」の短い形で出す (手本のサイドバーの形) */
export function resetsInCompact(resetsAt: string | null, now: Date): string | null {
  if (!resetsAt) return null;
  const ms = Date.parse(resetsAt) - now.getTime();
  if (!Number.isFinite(ms)) return null;
  if (ms <= 0) return "まもなく";
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d${hours % 24}h`;
}

/** 「5時間 42%（2時間10分後に戻る）」「追加トークン 19%（残り32億トークン）」の形の1行 */
export function usageWindowText(w: UsageWindow, now: Date): string {
  if (w.remaining) {
    return `${usageWindowLabel(w.kind)} ${Math.round(w.percent_used)}%（${w.remaining}）`;
  }
  const reset = resetsInLabel(w.resets_at, now);
  return `${usageWindowLabel(w.kind)} ${Math.round(w.percent_used)}%${reset ? `（${reset}に戻る）` : ""}`;
}

export function usageRestrictions(level: UsageLevel, grant: number | null, now: number) {
  const waived = grant !== null && now < grant;
  return {
    restrictStart: level !== "ok" && !waived,
    pause: level === "stop" && !waived,
    waived: level === "stop" && waived,
  };
}

export function workerUsagePolicy(
  shared: boolean,
  level: UsageLevel,
  grant: number | null,
  now: number,
) {
  // 使用量の例外で G-15 を通しても、Claude が必要な理由は G-17 で必要。
  return {
    restrictStart: shared && usageRestrictions(level, grant, now).restrictStart,
    needsReason: shared,
  };
}

export function activeUsage(usage: PoolUsage | null | undefined, now: number) {
  if (!usage) return null;
  const windows = usage.windows.filter((w) => !w.resets_at || Date.parse(w.resets_at) > now);
  return windows.length === usage.windows.length
    ? usage
    : { ...usage, windows, level: usageLevelOf(windows) };
}
