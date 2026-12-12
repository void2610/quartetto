import type { ConsoleExecutorDetail, ConsoleSnapshot } from "@quartetto/core/pure/console";

export function executorFromSnapshot(
  snapshot: ConsoleSnapshot,
  id: string,
): ConsoleExecutorDetail | null {
  const executor = snapshot.executors?.find((e) => e.id === id);
  if (!executor) return null;
  const leases = snapshot.leases.filter((lease) => lease.executor_id === id);
  const ids = new Set(leases.map((lease) => lease.id));
  const events = snapshot.events.filter((e) => e.lease_id !== null && ids.has(e.lease_id));
  return { executor, leases, events };
}
