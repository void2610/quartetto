import type { Operations } from "@quartetto/core/pure/operations";
import type { PoolUsageEntry } from "./usage-store.js";

// Caches are local to one process. The Hub owns leases and recorded measurements.
interface RuntimeState {
  operations?: Operations;
  runtimeDir?: string;
  museDoneNoReport: Record<string, { content: string; at: number }>;
  memoryCheckedAt: number | null;
  poolUsage: Record<string, PoolUsageEntry>;
  ghRateLimitUntil: number | null;
}

export const state: RuntimeState = {
  museDoneNoReport: {},
  poolUsage: {},
  memoryCheckedAt: null,
  ghRateLimitUntil: null,
};

export function operationRepository() {
  if (!state.operations)
    throw new Error("connection.json の operations.repository または QT_REPOSITORY が必要です");
  return state.operations.repository;
}
