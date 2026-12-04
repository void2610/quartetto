// Claude の契約枠の使用量 (5時間・1週間の窓)。mod が測って Hub の pool に書き、Console と通知のブリーフが読む。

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

/** ok: ふつう / save: 節約 (新しい作業は Muse へ) / stop: 上限の手前 (Claude の Worker を止める) */
export type UsageLevel = "ok" | "save" | "stop";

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

/** Claude の契約枠の pool の id (Conductor の USAGE_SOURCES の Claude 側と同じ) */
export const CLAUDE_USAGE_POOL_ID = "claude-subscription";

/**
 * pools から Claude の契約枠の使用量を取り出す。id で見つからなければ、
 * 5時間の窓を持つ pool (Claude の窓は 5時間・1週間) を Claude の枠とみなす。
 * リソース画面が PoolUsageMeters で出すのと同じ pool.usage を返す
 */
export function claudePoolUsageOf(
  pools: readonly { id: string; usage?: PoolUsage | null }[],
): PoolUsage | null {
  const byId = pools.find((p) => p.id === CLAUDE_USAGE_POOL_ID && p.usage);
  if (byId?.usage) return byId.usage;
  const byWindow = pools.find((p) => p.usage?.windows.some((w) => w.kind === "five_hour"));
  return byWindow?.usage ?? null;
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

/** 窓のうち最も厳しい水準 */
export function usageLevelOf(windows: readonly UsageWindow[]): UsageLevel {
  const levels = windows.map(windowLevelOf);
  if (levels.includes("stop")) return "stop";
  return levels.includes("save") ? "save" : "ok";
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
