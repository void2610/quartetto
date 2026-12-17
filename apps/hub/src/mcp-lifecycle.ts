import type { Env } from "./env.js";

/** The transaction itself writes the durable outbox. This just expedites a matching pending event. */
export async function scheduleMcpLifecycle(env: Env, taskId: string, occurredAt: string) {
  if (env.MCP_ENABLED !== "1" || !env.scheduleTaskEvent) return;
  const queued = await env.DB.prepare(
    `SELECT 1 FROM mcp_task_events e JOIN mcp_event_deliveries d ON d.event_id=e.id
     WHERE e.task_id=? AND e.occurred_at=? AND e.event_name IN ('worker.status','worker.needs_input','instruction.status')
     AND d.status='pending' AND d.attempts=0 LIMIT 1`,
  )
    .bind(taskId, occurredAt)
    .first()
    .catch(() => null); // A failed fast path must not change the authoritative write response.
  if (queued) env.scheduleTaskEvent(taskId, occurredAt);
}
