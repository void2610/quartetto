import { type PoolUsage, usageLevelOf } from "@quartetto/core/pure/usage";
import { type AgentSummary, type UsageReader, readUsage } from "./adapters/usage-common.js";
import { type UsageSource, usageSources } from "./adapters/usage.js";
import type { Caps } from "./caps.js";
import { hubGet } from "./hub-client.js";
import { usageDecision } from "./usage-policy.js";
import { loadUsage, poolUsageEntry, reportFailure, saveUsage } from "./usage-store.js";

export async function poolUsageTick(
  source: UsageSource,
  caps: Caps,
  hubUrl: string,
  now: Date,
  measure: UsageReader = source.measure,
) {
  const entry = poolUsageEntry(source.poolId);
  if (
    entry.measuring ||
    (entry.measuredAt !== null &&
      +now >= entry.measuredAt &&
      +now - entry.measuredAt < source.measureEveryMs)
  )
    return { reported: false };
  entry.measuring = true;
  entry.measuredAt = +now;
  try {
    const measurement = await readUsage(measure, caps, source.agent, hubUrl);
    if (!(await loadUsage(caps, hubUrl, source.poolId))) return { reported: false };
    // 送信が終われば測れるので、次の巡回で測り直す
    if (!measurement.ok && "busy" in measurement) {
      entry.measuredAt = null;
      return { reported: false };
    }
    if (!measurement.ok) {
      await reportFailure(caps, hubUrl, source, now, measurement.reason);
      return { reported: false };
    }
    const { windows } = measurement;
    const usage: PoolUsage = {
      windows,
      level: usageLevelOf(windows),
      measured_at: now.toISOString(),
    };
    const decision = usageDecision(source.kind, entry.usage, usage);
    if (decision.pausedByUsage) usage.paused_by_usage = true;
    const reported = await saveUsage(caps, hubUrl, source, usage, decision.pausedUntil, now);
    return { reported: reported ?? false };
  } finally {
    entry.measuring = false;
  }
}

export async function usageTicks(
  caps: Caps,
  hubUrl: string,
  now = new Date(),
  measures: Partial<Record<string, UsageReader>> = {},
) {
  const agents = (await hubGet(caps.fetch, hubUrl, "/v1/agents")) as { items?: AgentSummary[] };
  const sources = usageSources(agents.items ?? []);
  // A slow or unavailable provider must not prevent other accounts being sampled.
  return Promise.allSettled(
    sources.map((source) => poolUsageTick(source, caps, hubUrl, now, measures[source.poolId])),
  );
}
