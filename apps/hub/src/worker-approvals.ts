import { runnerProfile } from "@quartetto/core/pure/worker-target";

type Report = { status: string; result?: Record<string, unknown> };
type Start = { version: number; task_id: string; lease_id: string | null; control: string | null };

// The digest only identifies normalized text. It cannot tie consent to one occurrence or scope.
function observedApproval(kind: string, update: Report) {
  const result = update.result;
  return (
    runnerProfile(kind)?.approval === true &&
    update.status === "held" &&
    result?.state === "needs_input" &&
    result.approval_waiting === true &&
    typeof result.permission_digest === "string" &&
    /^[0-9a-f]{64}$/.test(result.permission_digest) &&
    typeof result.permission_request === "string" &&
    result.permission_request.trim().length > 0
  );
}

/** Same version guard and DB batch as the report. Never persists card text or exposes a decision. */
export function recordApprovalObservation(
  db: D1Database,
  condition: string,
  params: (string | number | null)[],
  start: Start,
  requestId: string,
  kind: string,
  update: Report,
  ts: string,
) {
  if (start.control !== null || !start.lease_id || !observedApproval(kind, update)) return [];
  return [
    db
      .prepare(
        `INSERT INTO worker_approval_observations(request_id,task_id,lease_id,start_version,observed_at)
         SELECT ?,?,?,?,? WHERE ${condition}
           AND EXISTS (SELECT 1 FROM tasks WHERE id=? AND status<>'cancelled')
           AND EXISTS (SELECT 1 FROM leases WHERE id=? AND status='active')
         ON CONFLICT(request_id) DO UPDATE SET
           task_id=excluded.task_id, lease_id=excluded.lease_id, start_version=excluded.start_version,
           observed_at=excluded.observed_at`,
      )
      .bind(
        requestId,
        start.task_id,
        start.lease_id,
        start.version + 1,
        ts,
        ...params,
        start.task_id,
        start.lease_id,
      ),
  ];
}

/** Caller must already have authorized and resolved the owned run, not pass an untrusted ID. */
export async function readApprovalObservation(db: D1Database, requestId: string) {
  const observed = await db
    .prepare(
      `SELECT a.observed_at, CASE
         WHEN json_extract(s.result,'$.approval_evidence')='text_only'
           THEN 'provider_occurrence_and_scope_unavailable'
         ELSE 'unverified_observation'
       END AS decision_blocker
       FROM worker_approval_observations a
       JOIN worker_starts s ON s.request_id=a.request_id AND s.version=a.start_version
         AND s.task_id=a.task_id AND s.lease_id=a.lease_id
       JOIN tasks t ON t.id=a.task_id AND t.status<>'cancelled'
       JOIN leases l ON l.id=a.lease_id AND l.status='active'
       WHERE a.request_id=? AND s.status='held' AND s.control IS NULL`,
    )
    .bind(requestId)
    .first<{
      observed_at: string;
      decision_blocker: "provider_occurrence_and_scope_unavailable" | "unverified_observation";
    }>();
  return observed
    ? {
        state: "observed" as const,
        observed_at: observed.observed_at,
        decision_supported: false as const,
        decision_blocker: observed.decision_blocker,
      }
    : null;
}
