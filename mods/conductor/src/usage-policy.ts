import type { MeteredKind } from "@quartetto/core/pure/agent-catalog";
import {
  type PoolUsage,
  type UsageLevel,
  type UsageWindow,
  stopUntilOf,
  usageAvailability,
  usageLimitUntilOf,
  usageWindowText,
} from "@quartetto/core/pure/usage";

/** 時刻を HH:MM (日本時間) で出す */
export function formatHmJst(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

/** 使用量が上限 (100%) の間、Console の会話に出す知らせ */
export function usageLimitMessage(limitUntil: string): string {
  const hm = formatHmJst(limitUntil);
  return `Conductor は Claude の使用量の上限で ${hm} まで返事ができません。発言は受け取っていて、${hm} に順に返事をします`;
}

export function windowsText(windows: readonly UsageWindow[], now: Date): string {
  return windows.map((w) => usageWindowText(w, now)).join("・");
}

const LEVEL_RANK: Record<UsageLevel, number> = { ok: 0, save: 1, stop: 2 };

/** 人間が使用量を気にするなと言っている間に、上限の手前に入ったときの文 */
function waivedStopText(windows: readonly UsageWindow[], waivedUntil: number, now: Date): string {
  return `Claude の使用量が上限の手前です（${windowsText(windows, now)}）。人間が使用量を気にするなと言っているので、${formatHmJst(new Date(waivedUntil).toISOString())} まで契約枠は止めず、Claude の Worker もそのまま続けます。`;
}

/** 水準が変わったときに Conductor へ伝える文 */
function levelChangeText(
  prev: UsageLevel,
  next: UsageLevel,
  windows: readonly UsageWindow[],
  pausedUntil: string | null,
  now: Date,
): string {
  const figures = windowsText(windows, now);
  if (next === "stop") {
    return [
      `Claude の使用量が上限の手前です（${figures}）。`,
      pausedUntil
        ? `Hub の契約枠を ${pausedUntil} まで止めたので、新しい Claude の Worker は立ちません。`
        : "",
      "動いている Claude の Worker を安全に止め（未コミットの変更は残し、タスクの data.paused に記録）、続きは agent_id を省いて自動割り当てに任せてください。自分のターンは最小限にしてください。",
    ].join("");
  }
  if (next === "save") {
    return LEVEL_RANK[prev] > LEVEL_RANK[next]
      ? `Claude の使用量が上限の手前を抜けました（${figures}）。使用量による停止を解除しました。節約は続け、新しい作業は自動割り当てに任せてください。`
      : `Claude の使用量が節約の水準に入りました（${figures}）。新しい作業は自動割り当てに任せ、Claude の Worker は新しく立てないでください。自分のターンも短くしてください。`;
  }
  return `Claude の使用量が戻りました（${figures}）。ほかの担当に回した作業や止めた Worker を、必要なら Claude の Worker に戻せます。`;
}

export function briefTag(kind: MeteredKind, usage: PoolUsage, now: Date): string {
  const availability = usageAvailability(usage, +now);
  if (availability === "extra") return "（追加トークンで継続可能）";
  const level = usage.level;
  if (kind === "claude" && level === "save") return "（節約中：新しい作業は自動割り当てへ）";
  if (level !== "stop") return "";
  if (kind === "claude") return "（上限の手前：Claude の Worker は止める）";
  return availability === "exhausted" ? "（上限に到達）" : "（上限の手前）";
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

export function needsPauseGrant(kind: MeteredKind, level: UsageLevel) {
  return kind === "claude" && usageRestrictions(level, null, 0).pause;
}

interface UsageDecision {
  limit?: { until: string | null; previous: string | null };
  pausedByUsage?: boolean;
  pausedUntil?: string | null;
  waived?: boolean;
  reason?: string;
  attention?: boolean;
}

export function usageDecision(
  kind: MeteredKind,
  prev: PoolUsage | null,
  usage: PoolUsage,
  wasWaived: boolean,
  grant: number | null,
  now: Date,
): UsageDecision {
  if (kind !== "claude") return {};
  const { level, windows } = usage;
  const prevLevel = prev?.level ?? "ok";
  const { waived, pause } = usageRestrictions(level, grant, now.getTime());
  const decision: UsageDecision = {
    waived,
    limit: {
      until: usageLimitUntilOf(windows),
      previous: prev ? usageLimitUntilOf(prev.windows) : null,
    },
  };
  if (pause) {
    const until = stopUntilOf(windows);
    if (until) decision.pausedUntil = until;
  } else if (prev?.paused_by_usage) {
    decision.pausedUntil = null;
  }
  decision.pausedByUsage =
    decision.pausedUntil === undefined ? prev?.paused_by_usage : decision.pausedUntil !== null;
  if (level !== prevLevel || (level === "stop" && wasWaived !== waived)) {
    decision.reason =
      waived && grant !== null
        ? waivedStopText(windows, grant, now)
        : levelChangeText(prevLevel, level, windows, decision.pausedUntil ?? null, now);
    decision.attention = !waived && (level === "stop" || prevLevel === "stop");
  }
  return decision;
}
