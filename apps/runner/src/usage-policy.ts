import type { MeteredKind } from "@quartetto/core/pure/agent-catalog";
import { type PoolUsage, stopUntilOf } from "@quartetto/core/pure/usage";

interface UsageDecision {
  pausedByUsage?: boolean;
  pausedUntil?: string | null;
}

// Leave manual pauses alone. Only the subscription's automatic pause may be cleared.
export function usageDecision(
  kind: MeteredKind,
  previous: PoolUsage | null,
  usage: PoolUsage,
): UsageDecision {
  if (kind !== "claude") return {};
  if (usage.level === "stop") {
    const until = stopUntilOf(usage.windows);
    if (until) return { pausedUntil: until, pausedByUsage: true };
    return previous?.paused_by_usage ? { pausedByUsage: true } : {};
  }
  return previous?.paused_by_usage ? { pausedUntil: null, pausedByUsage: false } : {};
}
