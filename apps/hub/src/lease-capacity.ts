import { now } from "./db/helpers.js";
import { ApiError, notFound } from "./errors.js";

type Placement = { executorId: string; hostId: string | null };
interface Capacity {
  position: number;
  executor_id: string;
  agent_id: string | null;
  host_id: string | null;
  pool_id: string | null;
  executor_active: number;
  executor_max: number | null;
  pool_active: number;
  pool_capacity: number | null;
  pool_paused_until: string | null;
  host_active: number | null;
  host_max: number | null;
  agent_active: number | null;
  agent_max: number | null;
  executor_busy: string | null;
  host_busy: string | null;
  blocked:
    | "executor_disabled"
    | "pool_missing"
    | "pool_paused"
    | "pool_full"
    | "executor_full"
    | "executor_busy"
    | "agent_disabled"
    | "agent_full"
    | "host_missing"
    | "host_disabled"
    | "host_full"
    | "host_busy"
    | null;
}

// Conductor の lease は台で新しく何も起こさないので、台の空きにも同じプロジェクトにも数えない
const HOLDS_HOST =
  "l.host_id = h.id AND l.status = 'active' AND NOT EXISTS (SELECT 1 FROM agents ca WHERE ca.id = l.agent_id AND ca.kind = 'conductor')";

// 一覧と取得失敗の診断にも INSERT と同じ条件を使う。複数の候補は json_each で一度に調べる。
const CAPACITY = `WITH requested AS (
 SELECT key AS position,json_extract(value,'$.executorId') AS executor_id,json_extract(value,'$.hostId') AS host_id,
 ? AS project_id, ? AS checked_at FROM json_each(?)
), facts AS MATERIALIZED (
 SELECT r.position,r.project_id,r.checked_at,e.id AS executor_id,e.enabled AS enabled,
 e.agent_id,COALESCE(e.host_id,r.host_id) AS host_id,e.pool_id,
 a.enabled AS agent_enabled,a.kind AS agent_kind,h.id AS found_host,h.enabled AS host_enabled,
 e.max_concurrency AS executor_max,a.max_concurrency AS agent_max,h.max_concurrency AS host_max,
 p.id AS found_pool,p.capacity AS pool_capacity,p.paused_until AS pool_paused_until,
 (SELECT COUNT(*) FROM leases l WHERE l.executor_id=e.id AND l.status='active') AS executor_active,
 CASE WHEN e.pool_id IS NULL THEN 0 ELSE (SELECT COUNT(*) FROM leases l JOIN executors e2 ON e2.id=l.executor_id
 WHERE e2.pool_id=p.id AND l.status='active') END AS pool_active,
 CASE WHEN a.max_concurrency IS NOT NULL THEN (SELECT COUNT(*) FROM leases l WHERE l.agent_id=a.id AND l.status='active') END AS agent_active,
 CASE WHEN h.max_concurrency IS NOT NULL THEN (SELECT COUNT(*) FROM leases l WHERE ${HOLDS_HOST}) END AS host_active,
 CASE WHEN COALESCE(json_extract(e.config,'$.one_lease_per_project'),1) <> 0 THEN
 (SELECT l.id FROM leases l WHERE l.executor_id=e.id AND l.project_id=r.project_id AND l.status='active' LIMIT 1) END AS executor_busy,
 CASE WHEN h.one_lease_per_project=1 THEN
 (SELECT l.id FROM leases l WHERE ${HOLDS_HOST} AND l.project_id=r.project_id LIMIT 1) END AS host_busy
 FROM requested r JOIN executors e ON e.id=r.executor_id
 LEFT JOIN pools p ON p.id=e.pool_id
 LEFT JOIN agents a ON a.id=e.agent_id
 LEFT JOIN hosts h ON h.id=COALESCE(e.host_id,r.host_id)
), decisions AS (
 SELECT *, CASE
 WHEN enabled<>1 THEN 'executor_disabled'
 WHEN pool_id IS NOT NULL AND found_pool IS NULL THEN 'pool_missing'
 WHEN pool_paused_until>checked_at THEN 'pool_paused'
 WHEN pool_active>=pool_capacity THEN 'pool_full'
 WHEN executor_active>=executor_max THEN 'executor_full'
 WHEN executor_busy IS NOT NULL THEN 'executor_busy'
 WHEN agent_id IS NOT NULL AND agent_enabled IS NOT 1 THEN 'agent_disabled'
 WHEN agent_active>=agent_max THEN 'agent_full'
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
    case "executor_disabled":
      return new ApiError("executor_disabled", `executor ${row.executor_id} is disabled`);
    case "pool_missing":
      return notFound("pool");
    case "pool_paused":
      return new ApiError("pool_paused", `pool ${row.pool_id} is paused`, {
        paused_until: row.pool_paused_until,
      });
    case "pool_full":
      return new ApiError("capacity_exceeded", "pool is at capacity", {
        pool: { active: row.pool_active, capacity: row.pool_capacity, id: row.pool_id },
      });
    case "executor_full":
      return new ApiError("capacity_exceeded", "executor is at capacity", {
        executor: { active: row.executor_active, max: row.executor_max },
      });
    case "executor_busy":
      return new ApiError("project_busy", "this executor already runs this project", {
        lease_id: row.executor_busy,
      });
    case "agent_disabled":
      return new ApiError("agent_disabled", `agent ${row.agent_id} is disabled`);
    case "agent_full":
      return new ApiError("capacity_exceeded", "agent is at capacity", {
        agent: { id: row.agent_id, active: row.agent_active, max: row.agent_max },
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
    .prepare(`${CAPACITY} SELECT * FROM decisions`)
    .bind(project, now(), JSON.stringify(placements))
    .all<Capacity>();
  return results.map((row) => ({ ...row, error: failure(row) }));
}

// 空き確認と書き込みを同じ SQL 文で行う。候補一覧の取得後に別の Worker が始まっている場合がある。
export async function tryAcquire(
  db: D1Database,
  leaseId: string,
  executorId: string,
  projectId: string,
  taskId: string | null,
  hostId: string | null,
) {
  const ts = now();
  const result = await db
    .prepare(`${CAPACITY}
 INSERT INTO leases (id,executor_id,agent_id,host_id,project_id,task_id,status,external_ref,acquired_at,updated_at)
 SELECT ?,executor_id,agent_id,host_id,project_id,?,'active','{}',checked_at,checked_at FROM decisions WHERE blocked IS NULL`)
    .bind(projectId, ts, JSON.stringify([{ executorId, hostId }]), leaseId, taskId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function diagnoseFailure(
  db: D1Database,
  executorId: string,
  projectId: string,
  hostId: string | null,
) {
  const [row] = await capacities(db, projectId, [{ executorId, hostId }]);
  if (!row) return notFound("executor");
  return row.error ?? new ApiError("capacity_exceeded", "no free slot", {});
}
