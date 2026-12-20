import { DEFAULT_RUNNER_KIND, RUNNER_KINDS } from "@quartetto/core/pure/worker-profile";
import { isMonitor, ownerAt } from "./conductor-monitor.js";
import { now } from "./db/helpers.js";
import { ApiError, notFound } from "./errors.js";
import { agentPoolSql, usesProviderSql } from "./pool-sql.js";

export type Placement = { agentId: string; providerId: string | null; hostId: string | null };
export interface Capacity {
  position: number;
  agent_id: string;
  provider_id: string | null;
  host_id: string | null;
  agent_kind: string;
  agent_active: number;
  agent_max: number | null;
  provider_active: number | null;
  provider_max: number | null;
  provider_pool_id: string | null;
  agent_pool_id: string | null;
  agent_usage: string | null;
  provider_usage: string | null;
  provider_pool_active: number;
  provider_pool_capacity: number | null;
  provider_pool_paused_until: string | null;
  agent_pool_active: number;
  agent_pool_capacity: number | null;
  agent_pool_paused_until: string | null;
  host_active: number | null;
  host_max: number | null;
  host_busy: string | null;
  blocked:
    | "provider_pool_paused"
    | "provider_full"
    | "provider_pool_full"
    | "agent_pool_paused"
    | "agent_pool_full"
    | "agent_disabled"
    | "agent_full"
    | "provider_disabled"
    | "requirements_unmet"
    | "host_missing"
    | "host_disabled"
    | "host_full"
    | "host_busy"
    | null;
}

// Conductor の lease は台で新しく何も起こさないので、台の空きにも同じプロジェクトにも数えない
const HOLDS_HOST =
  "l.host_id = h.id AND l.status = 'active' AND NOT EXISTS (SELECT 1 FROM agents ca WHERE ca.id = l.agent_id AND ca.kind = 'conductor')";
const POOL_ACTIVE = (pool: string) =>
  `(SELECT COUNT(DISTINCT l.id) FROM leases l LEFT JOIN agents la ON la.id=l.agent_id LEFT JOIN providers lp ON lp.id=l.provider_id WHERE l.status='active' AND (${agentPoolSql("la")}=${pool} OR lp.pool_id=${pool}))`;

// 一覧と取得失敗の診断にも INSERT と同じ条件を使う。複数の候補は json_each で一度に調べる。
// 配り先はエージェント＋提供先＋台の組で、エージェントの影の行は判定に使わない。
const CAPACITY = `WITH requested AS (
 SELECT key AS position,json_extract(value,'$.agentId') AS agent_id,json_extract(value,'$.providerId') AS provider_id,
 json_extract(value,'$.hostId') AS host_id,json_extract(value,'$.exclusive') AS exclusive_host,? AS project_id,? AS checked_at FROM json_each(?)
), facts AS MATERIALIZED (
 SELECT r.position,r.project_id,r.checked_at,a.id AS agent_id,a.kind AS agent_kind,a.enabled AS agent_enabled,
 r.provider_id,pr.enabled AS provider_enabled,r.host_id,
 ap.id AS agent_pool_id,pr.pool_id AS provider_pool_id,ap.usage AS agent_usage,pp.usage AS provider_usage,
 a.max_concurrency AS agent_max,pr.max_concurrency AS provider_max,h.max_concurrency AS host_max,
 h.id AS found_host,h.enabled AS host_enabled,
 pp.capacity AS provider_pool_capacity,pp.paused_until AS provider_pool_paused_until,
 ap.capacity AS agent_pool_capacity,ap.paused_until AS agent_pool_paused_until,
 (SELECT COUNT(*) FROM leases l WHERE l.agent_id=a.id AND l.status='active') AS agent_active,
 CASE WHEN pr.id IS NOT NULL THEN (SELECT COUNT(*) FROM leases l WHERE l.provider_id=pr.id AND l.status='active') END AS provider_active,
 CASE WHEN pr.pool_id IS NULL THEN 0 ELSE ${POOL_ACTIVE("pp.id")} END AS provider_pool_active,
 CASE WHEN ap.id IS NULL THEN 0 ELSE ${POOL_ACTIVE("ap.id")} END AS agent_pool_active,
 CASE WHEN h.max_concurrency IS NOT NULL THEN (SELECT COUNT(*) FROM leases l WHERE ${HOLDS_HOST}) END AS host_active,
 (SELECT l.id FROM leases l WHERE ${HOLDS_HOST} AND l.project_id=r.project_id
 AND (h.one_lease_per_project=1 OR r.exclusive_host=1 OR json_extract(l.external_ref,'$.runner_request_id') IS NOT NULL) LIMIT 1) AS host_busy
 FROM requested r JOIN agents a ON a.id=r.agent_id
 LEFT JOIN providers pr ON pr.id=r.provider_id
 LEFT JOIN pool_state pp ON pp.id=pr.pool_id
 LEFT JOIN pool_state ap ON ap.id=${agentPoolSql("a")}
 LEFT JOIN hosts h ON h.id=r.host_id
), decisions AS (
 SELECT *, CASE
 WHEN provider_pool_paused_until>checked_at THEN 'provider_pool_paused'
 WHEN provider_active>=provider_max THEN 'provider_full'
 WHEN provider_pool_active>=provider_pool_capacity THEN 'provider_pool_full'
 WHEN agent_pool_paused_until>checked_at THEN 'agent_pool_paused'
 WHEN agent_pool_active>=agent_pool_capacity THEN 'agent_pool_full'
 WHEN agent_enabled<>1 THEN 'agent_disabled'
 WHEN agent_active>=agent_max THEN 'agent_full'
 WHEN provider_id IS NOT NULL AND provider_enabled IS NOT 1 THEN 'provider_disabled'
 WHEN (${usesProviderSql("agent_kind")}) <> (provider_id IS NOT NULL) THEN 'requirements_unmet'
 WHEN host_id IS NULL OR agent_kind='conductor' THEN NULL
 WHEN found_host IS NULL THEN 'host_missing'
 WHEN host_enabled<>1 THEN 'host_disabled'
 WHEN host_active>=host_max THEN 'host_full'
 WHEN host_busy IS NOT NULL THEN 'host_busy'
 END AS blocked FROM facts
)`;

function failure(row: Capacity): ApiError | null {
  switch (row.blocked) {
    case null:
      return null;
    case "provider_pool_paused":
      return new ApiError("pool_paused", `pool ${row.provider_pool_id} is paused`, {
        paused_until: row.provider_pool_paused_until,
      });
    case "provider_full":
      return new ApiError("capacity_exceeded", "provider is at capacity", {
        provider: { id: row.provider_id, active: row.provider_active, max: row.provider_max },
      });
    case "provider_pool_full":
      return new ApiError("capacity_exceeded", "pool is at capacity", {
        pool: {
          active: row.provider_pool_active,
          capacity: row.provider_pool_capacity,
          id: row.provider_pool_id,
        },
      });
    case "agent_pool_paused":
      return new ApiError("pool_paused", `pool ${row.agent_pool_id} is paused`, {
        paused_until: row.agent_pool_paused_until,
      });
    case "agent_pool_full":
      return new ApiError("capacity_exceeded", "pool is at capacity", {
        pool: {
          active: row.agent_pool_active,
          capacity: row.agent_pool_capacity,
          id: row.agent_pool_id,
        },
      });
    case "agent_disabled":
      return new ApiError("agent_disabled", `agent ${row.agent_id} is disabled`);
    case "agent_full":
      return new ApiError("capacity_exceeded", "agent is at capacity", {
        agent: { id: row.agent_id, active: row.agent_active, max: row.agent_max },
      });
    case "provider_disabled":
      return new ApiError("provider_disabled", `provider ${row.provider_id} is disabled`);
    case "requirements_unmet":
      return new ApiError("requirements_unmet", "no provider for the Claude API agent", {
        agent_id: row.agent_id,
      });
    case "host_missing":
      return notFound("host");
    case "host_disabled":
      return new ApiError("host_disabled", `host ${row.host_id} is disabled`);
    case "host_full":
      return new ApiError("capacity_exceeded", "host is at capacity", {
        host: { id: row.host_id, active: row.host_active, max: row.host_max },
      });
    case "host_busy":
      return new ApiError("project_busy", "this host already runs this project", {
        lease_id: row.host_busy,
        host_id: row.host_id,
      });
  }
}

export async function capacities(db: D1Database, project: string, placements: Placement[]) {
  if (!placements.length) return [];
  const { results } = await db
    .prepare(`${CAPACITY} SELECT * FROM decisions ORDER BY position`)
    .bind(project, now(), JSON.stringify(placements))
    .all<Capacity>();
  return results.map((row) => ({ ...row, error: failure(row) }));
}

type RunnerStart = {
  requestId: string;
  host: string;
  monitorOwner?: string;
  requester?: string;
  reuseFence?: { sourceVersion: number; targetUpdatedAt: string };

  input?: {
    kind: string;
    from_lease_id?: string;
    organizer_delivery?: string;
    provider_id?: string;
  };
};

// 空き確認と書き込みを同じ SQL 文で行う。候補一覧の取得後に別の Worker が始まっている場合がある。
export async function tryAcquire(
  db: D1Database,
  leaseId: string,
  placement: Placement,
  projectId: string,
  taskId: string | null,
  start?: RunnerStart,
) {
  const ts = now();
  const reservation = start?.input;
  const requestId = start?.requestId;
  const claim = !!start && !reservation;
  const guard = claim
    ? `AND agent_kind IN (SELECT value FROM json_each(?)) AND EXISTS (
       SELECT 1 FROM worker_starts s JOIN tasks t ON t.id=s.task_id JOIN projects p ON p.id=t.project_id
       WHERE s.request_id=? AND s.task_id=? AND s.status='queued' AND s.lease_id IS NULL AND t.status='open'
       AND p.id=decisions.project_id AND p.status!='archived'
       AND NOT EXISTS (SELECT 1 FROM mcp_existing_task_starts b WHERE b.run_id=s.request_id
         AND (b.task_id<>t.id OR b.project_id<>t.project_id OR b.expected_updated_at<>t.updated_at
           OR b.expires_at<=unixepoch('subsec')*1000
           OR EXISTS(SELECT 1 FROM leases other WHERE other.task_id=t.id AND other.status='active')))
       AND COALESCE(json_extract(s.input,'$.kind'),?)=decisions.agent_kind
       AND (json_extract(s.input,'$.host_id') IS NULL OR json_extract(s.input,'$.host_id')=decisions.host_id)
       AND (json_extract(s.input,'$.provider_id') IS NULL OR json_extract(s.input,'$.provider_id')=decisions.provider_id))`
    : `AND (? IS NULL OR EXISTS(SELECT 1 FROM tasks WHERE id=? AND project_id=decisions.project_id AND status NOT IN ('done','cancelled')))
       AND NOT EXISTS (SELECT 1 FROM worker_starts WHERE task_id=? AND status IN ('queued','starting','running','held'))`;
  const previous = reservation?.from_lease_id;
  const reserveGuard = reservation
    ? `AND agent_kind=? AND NOT EXISTS (
    SELECT 1 FROM leases WHERE task_id=? AND status='active')
    AND (? IS NULL OR EXISTS (
      SELECT 1 FROM worker_starts s JOIN leases l ON l.id=s.lease_id
      WHERE s.lease_id=? AND s.status='finished' AND s.task_id<>? AND json_extract(s.input,'$.organizer_delivery') IS NULL AND s.host_id=? AND l.status='released'
      AND l.project_id=decisions.project_id AND l.agent_id=decisions.agent_id
      AND l.host_id IS decisions.host_id AND l.provider_id IS decisions.provider_id
      AND NOT EXISTS (SELECT 1 FROM worker_starts r WHERE r.previous_lease_id=l.id)
    ))`
    : "";
  const reuseFence = start?.reuseFence;
  const reuseGuard = reuseFence
    ? `AND EXISTS (SELECT 1 FROM tasks t JOIN projects p ON p.id=t.project_id
       JOIN worker_starts source ON source.lease_id=?
       JOIN mcp_existing_task_starts b ON b.run_id=?
       WHERE t.id=? AND t.project_id=decisions.project_id AND p.status='active'
       AND t.updated_at=? AND t.status='open' AND source.version=?
       AND b.task_id=t.id AND b.project_id=t.project_id AND b.source_lease_id=source.lease_id
       AND b.expires_at>unixepoch('subsec')*1000)`
    : "";
  const organizerGuard = reservation?.organizer_delivery
    ? `AND NOT EXISTS (SELECT 1 FROM worker_starts WHERE status IN ('queued','starting','running','held')
      AND json_extract(input,'$.organizer_delivery') IS NOT NULL)
      AND (? IS NULL OR (
        ${isMonitor}
        AND EXISTS (SELECT 1 FROM organizer_settings WHERE singleton=1 AND agent_id=decisions.agent_id
          AND provider_id IS decisions.provider_id AND host_id IS decisions.host_id)))`
    : "";
  // 候補の選択直後に無効にした端末への割り当てを防ぐ。
  const runnerGuard = start
    ? `AND NOT EXISTS (
    SELECT 1 FROM runner_nodes n LEFT JOIN connection_keys k ON k.id=n.key_id AND k.revoked_at IS NULL
    WHERE n.host_id=? AND (n.enabled=0 OR k.id IS NULL OR n.health IS NULL OR
      json_extract(n.health,'$.projects."'||decisions.project_id||'"') IS NOT 'ok'))`
    : "";
  const insert = db
    .prepare(
      `${CAPACITY}
 INSERT INTO leases (id,agent_id,provider_id,host_id,project_id,task_id,status,external_ref,acquired_at,updated_at)
 SELECT ?,agent_id,provider_id,host_id,project_id,?,'active',?,checked_at,checked_at FROM decisions WHERE blocked IS NULL ${guard} ${reserveGuard} ${organizerGuard} ${reuseGuard} ${runnerGuard}`,
    )
    .bind(
      projectId,
      ts,
      JSON.stringify([{ ...placement, exclusive: Boolean(requestId) }]),
      leaseId,
      taskId,
      JSON.stringify({
        runner_request_id: requestId,
        organizer: reservation?.organizer_delivery ? true : undefined,
      }),
      ...(claim
        ? [JSON.stringify(RUNNER_KINDS), requestId, taskId, DEFAULT_RUNNER_KIND]
        : [taskId, taskId, taskId]),
      ...(reservation
        ? [reservation.kind, taskId, previous ?? null, previous ?? null, taskId, start.host]
        : []),
      ...(organizerGuard
        ? [start?.monitorOwner ?? null, ...ownerAt(start?.monitorOwner ?? "")]
        : []),
      ...(reuseFence
        ? [previous, requestId, taskId, reuseFence.targetUpdatedAt, reuseFence.sourceVersion]
        : []),
      ...(start ? [start.host] : []),
    );
  const result = start
    ? (
        await db.batch([
          insert,
          reservation
            ? db
                .prepare(`INSERT INTO worker_starts(request_id,task_id,input,status,host_id,lease_id,created_at,updated_at,previous_lease_id,requester)
              SELECT ?,task_id,?,'queued',?,id,acquired_at,acquired_at,?,? FROM leases WHERE id=?`)
                .bind(
                  requestId,
                  JSON.stringify(reservation),
                  start.host,
                  previous ?? null,
                  start.requester ?? null,
                  leaseId,
                )
            : db
                .prepare(`UPDATE worker_starts SET status='starting', lease_id=?,host_id=?,reason=NULL,updated_at=?
      WHERE request_id=? AND status='queued' AND EXISTS (SELECT 1 FROM leases WHERE id=?)`)
                .bind(leaseId, start.host, ts, requestId, leaseId),
          db
            .prepare(`INSERT INTO events(task_id,lease_id,type,payload,created_at)
      SELECT task_id,id,'lease.acquired',json_object('agent_id',agent_id,'provider_id',provider_id,'host_id',host_id,'project_id',project_id),acquired_at FROM leases WHERE id=?`)
            .bind(leaseId),
        ])
      )[0]
    : await insert.run();
  return (result?.meta.changes ?? 0) > 0;
}

export async function diagnoseFailure(db: D1Database, placement: Placement, projectId: string) {
  const [row] = await capacities(db, projectId, [placement]);
  if (!row) return notFound("agent");
  return row.error ?? new ApiError("capacity_exceeded", "no free slot", {});
}
