import type { Env } from "./env.js";
import { configuredWebhookOrigins } from "./mcp-event-transport.js";

const stallMs = 10 * 60_000;
const sampleGapMs = 45_000;

/** Runs in the same batch as the owning Runner's version/lease-checked report. */
export function mcpTaskProgress(
  env: Env,
  gate: string,
  params: (string | number)[],
  row: { task_id: string; project_id: string; lease_id: string | null; task_status: string },
  quiet: boolean,
  previousProgress: string | null,
  progress: string | null,
  observed: string,
): D1PreparedStatement[] {
  if (
    env.MCP_ENABLED !== "1" ||
    !(env.MCP_EVENTS_CLIENTS || env.MCP_EVENTS_OAUTH) ||
    !env.MCP_EVENTS_ENCRYPTION_KEY ||
    env.MCP_STALLED_EVENTS_ENABLED !== "1" ||
    !configuredWebhookOrigins(env.MCP_WEBHOOK_ORIGINS).size ||
    !row.lease_id
  )
    return [];
  const db = env.DB;
  const seen = Date.parse(observed);
  if (!quiet || !progress || progress !== previousProgress || row.task_status !== "in_progress") {
    return [
      db
        .prepare(`DELETE FROM mcp_task_progress_samples WHERE lease_id=? AND ${gate}`)
        .bind(row.lease_id, ...params),
    ];
  }
  return [
    db
      .prepare(
        `INSERT INTO mcp_task_progress_samples (lease_id,progress_at,first_seen,last_seen)
        SELECT ?,?,?,? WHERE ${gate} AND EXISTS (
          SELECT 1 FROM mcp_event_subscriptions WHERE project_id=? AND event_name='task.stalled' AND expires_at>?
        )
        ON CONFLICT(lease_id) DO UPDATE SET
          first_seen=CASE WHEN progress_at=excluded.progress_at AND last_seen>=? THEN first_seen ELSE excluded.first_seen END,
          last_seen=excluded.last_seen,progress_at=excluded.progress_at`,
      )
      .bind(
        row.lease_id,
        progress,
        seen,
        seen,
        ...params,
        row.project_id,
        seen,
        seen - sampleGapMs,
      ),
    db
      .prepare(
        `INSERT OR IGNORE INTO mcp_task_events(
          id,event_name,project_id,task_id,lease_id,activity_at,occurred_at,
          stall_first_seen_ms,stall_last_seen_ms)
        SELECT 'evt_'||lower(hex(randomblob(16))),'task.stalled',?,?,?,?,?,first_seen,last_seen
        FROM mcp_task_progress_samples WHERE lease_id=? AND progress_at=? AND last_seen=? AND first_seen<=?
        AND ${gate} AND EXISTS (
          SELECT 1 FROM mcp_event_subscriptions WHERE project_id=? AND event_name='task.stalled' AND expires_at>?
        )`,
      )
      .bind(
        row.project_id,
        row.task_id,
        row.lease_id,
        progress,
        observed,
        row.lease_id,
        progress,
        seen,
        seen - stallMs,
        ...params,
        row.project_id,
        seen,
      ),
  ];
}
