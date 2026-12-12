import type {
  ConsoleAgentDetail,
  ConsoleHostDetail,
  ConsoleResourceEventItem,
  ConsoleSnapshot,
  ConsoleTaskDetail,
} from "@quartetto/core/pure/console";

export function taskFromSnapshot(snapshot: ConsoleSnapshot, id: string): ConsoleTaskDetail | null {
  const task = snapshot.tasks.find((t) => t.id === id);
  if (!task) return null;
  return {
    task,
    leases: snapshot.leases.filter((l) => l.task_id === id),
    artifacts: [],
    events: snapshot.events.filter((e) => e.task_id === id),
  };
}

function activeWork(snapshot: ConsoleSnapshot, key: "agent_id" | "host_id", id: string) {
  const leases = snapshot.leases.filter((l) => l.status === "active" && l[key] === id);
  const byId = new Map(leases.map((l) => [l.id, l]));
  const titles = new Map(snapshot.tasks.map((t) => [t.id, t.title]));
  const events: ConsoleResourceEventItem[] = [];
  for (const event of snapshot.events) {
    const lease = event.lease_id === null ? undefined : byId.get(event.lease_id);
    if (!lease) continue;
    events.push({
      ...event,
      task_title: event.task_id === null ? null : (titles.get(event.task_id) ?? null),
      agent_id: lease.agent_id ?? null,
      host_id: lease.host_id ?? null,
    });
  }
  return { leases, events };
}

export function agentFromSnapshot(
  snapshot: ConsoleSnapshot,
  id: string,
): ConsoleAgentDetail | null {
  const agent = snapshot.agents?.find((a) => a.id === id);
  return agent ? { agent, ...activeWork(snapshot, "agent_id", id) } : null;
}

export function hostFromSnapshot(snapshot: ConsoleSnapshot, id: string): ConsoleHostDetail | null {
  const host = snapshot.hosts?.find((h) => h.id === id);
  return host ? { host, ...activeWork(snapshot, "host_id", id) } : null;
}
