import { agentPoolId } from "@quartetto/core/pure/agent-catalog";
import { type PoolUsage, usageAvailability } from "@quartetto/core/pure/usage";
import { sharesConductorPool } from "@quartetto/core/pure/worker-guard";
import { parseJson } from "./db/helpers.js";
import type { Candidate } from "./routes/leases.js";

export function exhausted(raw: string | null, now: number): boolean {
  const usage = parseJson<PoolUsage | null>(raw, null);
  return !!usage?.windows && usageAvailability(usage, now) === "exhausted";
}

export function isBusy(reason: string | null) {
  return reason === "capacity_exceeded" || reason === "project_busy";
}

export function delegation(
  candidates: Candidate[],
  options: { runner?: boolean; parallel?: boolean; exclude_pool_id?: string },
) {
  const workers = candidates.filter(
    (c) =>
      c.kind !== "conductor" &&
      (!options.runner || !sharesConductorPool(c)) &&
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
