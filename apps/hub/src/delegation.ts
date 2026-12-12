import { agentPoolId } from "@quartetto/core/pure/agent-catalog";
import { type PoolUsage, USAGE_REPORT_EVERY_MS } from "@quartetto/core/pure/usage";
import { parseJson } from "./db/helpers.js";
import type { Candidate } from "./routes/leases.js";

export function exhausted(raw: string | null, now: number): boolean {
  const usage = parseJson<PoolUsage | null>(raw, null);
  // リセット時刻のない測定値で、報告の途絶えた契約を永久に除外しない。
  return (
    usage?.windows?.some(
      (w) =>
        w.percent_used >= 100 &&
        (w.resets_at
          ? Date.parse(w.resets_at) > now
          : Date.parse(usage.measured_at) + 2 * USAGE_REPORT_EVERY_MS > now),
    ) ?? false
  );
}

export function isBusy(reason: string | null) {
  return reason === "capacity_exceeded" || reason === "project_busy";
}

export function delegation(
  candidates: Candidate[],
  options: { parallel?: boolean; exclude_pool_id?: string },
) {
  const workers = candidates.filter(
    (c) =>
      c.kind !== "conductor" &&
      (!options.exclude_pool_id || agentPoolId(c) !== options.exclude_pool_id),
  );
  const available = workers.filter((c) => c.available);
  const primary = available.filter((c) => c.is_primary);
  const waiting = workers.find((c) => c.is_primary && isBusy(c.reason));
  if (!options.parallel && (primary.length || waiting)) {
    return { targets: primary, waitFor: primary.length ? null : (waiting?.agent_id ?? null) };
  }
  return { targets: available, waitFor: null };
}
