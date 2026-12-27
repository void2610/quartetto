import { generateId, leasePatchSchema, slugSchema, workerBriefSchema } from "@quartetto/core";
import { usesApiProvider } from "@quartetto/core/pure/agent-catalog";
import { activityLine } from "@quartetto/core/pure/console";
import { taskTitleOf } from "@quartetto/core/pure/task-title";
import { workerBriefRefusal } from "@quartetto/core/pure/worker-guard";
import { DEFAULT_RUNNER_KIND, isRunnerKind } from "@quartetto/core/pure/worker-profile";
import {
  canInterruptRunner,
  runnerProfile,
  validRunnerTarget,
} from "@quartetto/core/pure/worker-target";
import { workloadFullReason } from "@quartetto/core/pure/workloads";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { notifyConsoleView } from "../console-inbox.js";
import { addEvent, now } from "../db/helpers.js";
import type { Env, HubVariables } from "../env.js";
import { ApiError, notFound } from "../errors.js";
import { type ExternalGrant, externalRefusal, externalStartId } from "../external-clients.js";
import { reportHostRestart, restartForPoll, restartReport } from "../host-restarts.js";
import { tryAcquire } from "../lease-capacity.js";
import { scheduleMcpLifecycle } from "../mcp-lifecycle.js";
import { mcpOwners, mcpStartGrants } from "../mcp-oauth.js";
import { mcpTaskProgress } from "../mcp-task-progress.js";
import { museLaunchIssue } from "../muse-launch.js";
import { runnerDocumentStatements } from "../runner-deliverables.js";
import {
  authorizedRunners,
  isAuthorizedRunner,
  readyRunners,
  runnerHostFor,
  runnerKeyMatches,
} from "../runner-hosts.js";
import { recomputeTaskState } from "../task-state.js";
import { writeTask } from "../task-write.js";
import { readApprovalObservation, recordApprovalObservation } from "../worker-approvals.js";
import { workerBranch } from "../worker-branch.js";
import { checkBrief } from "../worker-guard.js";
import { retimeInstructions } from "../worker-instructions.js";
import { computeCandidates, projectDefaultRequires } from "./leases.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/);
const CLAIM_LIMIT = 8;
const queueTimestamp = z.string().datetime({ precision: 3 });
const queueCursor = z
  .tuple([queueTimestamp, queueTimestamp, id])
  .refine(([through, after]) => after <= through);
const claimBatch = z.object({ keys: z.array(id).min(1).max(CLAIM_LIMIT) }).strict();
const request = workerBriefSchema
  .pick({ goal: true, acceptance: true })
  .extend({
    request_id: id,
    project_id: id,
    kind: z.string().refine(isRunnerKind, "Runner が扱えない種類です").optional(),
    provider_id: id.optional(),
    host_id: slugSchema.optional(),
    branch: workerBranch.optional(),
    acceptance: workerBriefSchema.shape.acceptance.min(1),
  })
  .strict()
  .refine((v) => !v.provider_id || usesApiProvider(v.kind ?? DEFAULT_RUNNER_KIND), {
    message: "提供先は API を使う種類でだけ指定できます",
    path: ["provider_id"],
  });

// 種類を通知しない Runner は Codex の作業だけを引き継げる。
function supported(kinds?: string) {
  return kinds === undefined ? [DEFAULT_RUNNER_KIND] : kinds.split(",").filter(isRunnerKind);
}
const supportedSql =
  "COALESCE(json_extract(s.input,'$.kind'),?) IN (SELECT value FROM json_each(?))";

const report = z
  .object({
    lease_id: id,
    version: z.number().int().nonnegative(),
    status: z.enum(["running", "held", "failed", "finished"]),
    reason: z.string().min(1).max(2000).optional(),
    external_ref: z.record(z.unknown()).optional(),
    result: z.record(z.unknown()).optional(),
    progress_observation: z.enum(["confirmed_idle", "unconfirmed"]).optional(),
    // 間引いた間も観測が45秒より空かず続いていたか。無い報告は従来どおり間隔で判断する
    progress_observations_continuous: z.boolean().optional(),
    activity: leasePatchSchema
      .pick({ activity_text: true, last_activity_at: true })
      .strict()
      .optional(),
  })
  .strict();

interface Row {
  request_id: string;
  task_id: string;
  input: string;
  status: string;
  reason: string | null;
  lease_id: string | null;
  host_id: string | null;
  provider_id: string | null;
  external_ref: string | null;
  activity_text: string | null;
  last_activity_at: string | null;
  result: string | null;
  task_status: string;
  project_status: string | null;
  project_id: string;
  version: number;
  control: "close" | "cancel" | "interrupt" | null;
  previous_lease_id: string | null;
  branch_override: string | null;
  requester: string | null;
  updated_at: string;
  lease_status: string | null;
  lease_released_at: string | null;
  lease_release_reason: string | null;
}

const select = `SELECT s.*,t.status AS task_status,t.project_id,p.status AS project_status,l.provider_id,l.external_ref,l.activity_text,l.last_activity_at,l.status AS lease_status,l.released_at AS lease_released_at,l.release_reason AS lease_release_reason
 FROM worker_starts s JOIN tasks t ON s.task_id=t.id LEFT JOIN projects p ON p.id=t.project_id LEFT JOIN leases l ON s.lease_id=l.id`;
const find = (db: D1Database, key: string) =>
  db.prepare(`${select} WHERE s.request_id=?`).bind(key).first<Row>();
function view(row: Row | null) {
  if (!row) throw notFound("start");
  const input = JSON.parse(row.input) as z.infer<typeof request> & {
    origin?: "external";
  };
  const {
    requester: _requester,
    lease_status: _leaseStatus,
    lease_released_at: _leaseReleasedAt,
    lease_release_reason: _leaseReleaseReason,
    ...rest
  } = row;
  return {
    ...rest,
    branch_override: row.branch_override ? JSON.parse(row.branch_override) : undefined,
    kind: input.kind ?? DEFAULT_RUNNER_KIND,
    input,
    external_ref: row.external_ref ? JSON.parse(row.external_ref) : null,
    result: row.result ? JSON.parse(row.result) : null,
  };
}

interface ExistingTaskBinding {
  run_id: string;
  client_id: string;
  request_id: string;
  task_id: string;
  project_id: string;
  principal_id: string;
  expected_updated_at: string;
  expires_at: number;
  source_request_id?: string | null;
  source_lease_id?: string | null;
  source_version?: number | null;
}

async function existingTaskRefusal(env: Env, binding: ExistingTaskBinding, kind: string) {
  const grant = mcpStartGrants(env).find((entry) => entry.id === binding.client_id);
  const owner = (await mcpOwners(env)).find((entry) => entry.id === binding.principal_id);
  if (
    binding.expires_at <= Date.now() ||
    !owner ||
    owner.start_client_id !== binding.client_id ||
    (binding.source_request_id && !owner.run_permissions?.includes("reuse")) ||
    !owner.projects.includes(binding.project_id) ||
    !owner.existing_task_start_projects?.includes(binding.project_id) ||
    !isRunnerKind(kind) ||
    externalRefusal(grant, binding.project_id, kind)
  )
    return "existing_task_start_not_permitted";
  return null;
}

async function reusableSource(
  env: Env,
  client: ExternalGrant,
  binding: ExistingTaskBinding,
  kind: string,
  hostId?: string,
) {
  if (!binding.source_request_id || !binding.source_lease_id || binding.source_version == null)
    throw notFound("start");
  const source = await ownedExternalRun(
    env,
    client,
    binding.principal_id,
    binding.source_request_id,
    binding.project_id,
  );
  const placement = await env.DB.prepare(
    "SELECT agent_id,provider_id,host_id FROM leases WHERE id=? AND status='released'",
  )
    .bind(binding.source_lease_id)
    .first<{ agent_id: string; provider_id: string | null; host_id: string | null }>();
  if (
    source.version !== binding.source_version ||
    source.lease_id !== binding.source_lease_id ||
    source.task_id === binding.task_id ||
    source.kind !== kind ||
    source.status !== "finished" ||
    source.result?.status !== "done" ||
    !placement ||
    !source.host_id ||
    (hostId && placement.host_id !== hostId) ||
    !runnerProfile(source.kind)?.reuse
  )
    throw new ApiError("stale_base", "完了・返却済みの同じ担当の別タスクにだけ引き継げます");
  return { source, placement };
}

async function register(
  env: Env,
  input: z.infer<typeof request>,
  requester: string,
  binding?: ExistingTaskBinding,
) {
  const db = env.DB;
  const key = input.request_id;
  const brief = {
    ...input,
    origin: "external",
    ...(binding?.source_lease_id ? { from_lease_id: binding.source_lease_id } : {}),
  };
  const body = JSON.stringify(brief);
  const existing = (row: Row) => {
    if (
      (binding?.source_request_id
        ? JSON.stringify({ ...JSON.parse(row.input), provider_id: undefined }) !== body
        : row.input !== body) ||
      (binding && row.task_id !== binding.task_id) ||
      row.requester !== requester
    )
      throw new ApiError("already_exists", "同じ依頼 ID に別の内容が登録されています");
    return view(row);
  };
  const prior = await find(db, key);
  if (prior) return existing(prior);
  checkBrief(input.acceptance);
  if (!(await authorizedRunners(env)).length)
    throw new ApiError("agent_offline", "Runner のホストが設定されていません");
  const project = await db
    .prepare("SELECT status,config FROM projects WHERE id=?")
    .bind(input.project_id)
    .first<{ status: string; config: string }>();
  if (!project) throw notFound("project");
  if (project.status === "archived")
    throw new ApiError("project_archived", "保管済みのプロジェクトです");
  const requires = projectDefaultRequires(input.project_id, project.config);
  await assertProjectRepository(db, input.project_id, input.goal, [input.project_id]);
  if (binding?.source_request_id) {
    const client = mcpStartGrants(env).find((entry) => entry.id === binding.client_id);
    if (!client) throw notFound("start");
    const { source, placement } = await reusableSource(
      env,
      client,
      binding,
      input.kind ?? DEFAULT_RUNNER_KIND,
      input.host_id,
    );
    const hosts = await readyRunners(env, input.project_id);
    const candidates = await computeCandidates(
      db,
      projectDefaultRequires(input.project_id, project.config),
      input.project_id,
      hosts,
    );
    const target = candidates.find(
      (c) =>
        c.available &&
        c.agent_id === placement.agent_id &&
        c.host_id === placement.host_id &&
        c.provider_id === placement.provider_id &&
        c.kind === source.kind &&
        runnerHostFor(hosts, c) === source.host_id,
    );
    if (!target || !source.host_id || binding.source_version == null)
      throw new ApiError("stale_base", "元の担当・提供先・Runner が利用できません");
    const reserved = await tryAcquire(
      db,
      generateId("lease"),
      { agentId: placement.agent_id, hostId: placement.host_id, providerId: placement.provider_id },
      input.project_id,
      binding.task_id,
      {
        requestId: key,
        host: source.host_id,
        requester: requester ?? undefined,
        input: {
          ...brief,
          kind: source.kind,
          provider_id: placement.provider_id ?? undefined,
          from_lease_id: binding.source_lease_id ?? undefined,
        },
        reuseFence: {
          sourceVersion: binding.source_version,
          targetUpdatedAt: binding.expected_updated_at,
        },
      },
    );
    const stored = await find(db, key);
    if (
      !stored ||
      (!reserved &&
        (stored.task_id !== binding.task_id ||
          stored.previous_lease_id !== binding.source_lease_id ||
          stored.requester !== requester))
    )
      throw new ApiError("stale_base", "引き継ぎ元か作業先の状態が変わりました");
    return view(stored);
  }
  // 端末指定は候補を狭めるだけ。指定が誤っていても別の台や台なしで始めない。
  if (input.host_id) {
    const hosts = await readyRunners(env, input.project_id);
    const candidates = await computeCandidates(db, requires, input.project_id, hosts, {
      host: input.host_id,
      kind: input.kind ?? DEFAULT_RUNNER_KIND,
      providerId: input.provider_id,
    });
    if (!candidates.some((candidate) => candidate.host_id === input.host_id))
      throw new ApiError("agent_offline", "指定した作業ホストはこの依頼で利用できません");
  }
  if (binding) {
    // Keep the original task; queue only while it is the same open, unassigned version.
    await db
      .prepare(
        `INSERT INTO worker_starts(request_id,task_id,input,status,requester,created_at,updated_at)
       SELECT ?,t.id,?,'queued',?,?,? FROM tasks t JOIN projects p ON p.id=t.project_id
       WHERE t.id=? AND t.project_id=? AND t.updated_at=? AND t.status='open' AND p.status='active'
       AND NOT EXISTS(SELECT 1 FROM leases l WHERE l.task_id=t.id AND l.status='active')
       AND NOT EXISTS(SELECT 1 FROM worker_starts s WHERE s.task_id=t.id AND s.status IN ('queued','starting','running','held'))
       ON CONFLICT(request_id) DO NOTHING`,
      )
      .bind(
        key,
        body,
        requester,
        now(),
        now(),
        binding.task_id,
        binding.project_id,
        binding.expected_updated_at,
      )
      .run();
    const stored = await find(db, key);
    if (!stored) throw new ApiError("stale_base", "タスクの状態が変わったか、割当済みです");
    return existing(stored);
  }
  const taskId = generateId("task");
  const ts = now();
  try {
    await writeTask(env, (write) =>
      write({
        kind: "insert",
        id: taskId,
        projectId: input.project_id,
        parentId: null,
        title: taskTitleOf(input.goal),
        status: "open",
        notes: "",
        data: body,
        createdAt: ts,
        updatedAt: ts,
        together: db
          .prepare(
            "INSERT INTO worker_starts(request_id,task_id,input,status,requester,created_at,updated_at) VALUES (?,?,?,'queued',?,?,?)",
          )
          .bind(key, taskId, body, requester, ts, ts),
      }),
    );
  } catch (err) {
    const concurrent = await find(db, key);
    if (concurrent) return existing(concurrent);
    throw err;
  }
  return view(await find(db, key));
}

const EXTERNAL_BATCH = 8;
const externalOwner = (clientId: string) => `external:${clientId}`;

const readExternalBody = (body: string) => {
  try {
    return request.parse(JSON.parse(body));
  } catch {
    return null;
  }
};

export async function admitExternalStarts(env: Env, refuseWithoutGrant: boolean) {
  const db = env.DB;
  const clients = mcpStartGrants(env);
  if (!clients.some((entry) => Date.parse(entry.expires_at) > Date.now()) && !refuseWithoutGrant)
    return 0;
  const { results } = await db
    .prepare(
      "SELECT client_id,request_id,input,mcp_owner FROM external_start_inbox WHERE status='pending' ORDER BY created_at,client_id,request_id LIMIT ?",
    )
    .bind(EXTERNAL_BATCH)
    .all<{ client_id: string; request_id: string; input: string; mcp_owner: string | null }>();
  let changed = 0;
  for (const row of results) {
    const input = readExternalBody(row.input);
    const client = clients.find((entry) => entry.id === row.client_id);
    let status: "accepted" | "refused" = "refused";
    let taskId: string | null = null;
    let reason: string | null;
    if (!row.mcp_owner || !input || input.request_id !== row.request_id)
      reason = "外部依頼の形式が不正です";
    else {
      reason = externalRefusal(client, input.project_id, input.kind ?? DEFAULT_RUNNER_KIND);
      if (!reason) {
        try {
          const key = await externalStartId(row.client_id, row.request_id);
          const existingTask = await db
            .prepare("SELECT * FROM mcp_existing_task_starts WHERE run_id=?")
            .bind(key)
            .first<ExistingTaskBinding>();
          if (
            existingTask &&
            (await existingTaskRefusal(env, existingTask, input.kind ?? DEFAULT_RUNNER_KIND))
          )
            throw new ApiError("forbidden", "既存タスクへの起動許可が失効しました");
          taskId = (
            await register(
              env,
              { ...input, request_id: key },
              externalOwner(row.client_id),
              existingTask ?? undefined,
            )
          ).task_id;
          status = "accepted";
        } catch (err) {
          if (!(err instanceof ApiError) || err.code === "internal") continue;
          reason = err.message;
        }
      }
    }
    const updated = await db
      .prepare(
        "UPDATE external_start_inbox SET status=?,reason=?,updated_at=? WHERE client_id=? AND request_id=? AND status='pending'",
      )
      .bind(status, reason, now(), row.client_id, row.request_id)
      .run();
    if (!updated.meta.changes) continue;
    changed++;
    await addEvent(db, { taskId }, "start.external", {
      client_id: row.client_id,
      request_id: row.request_id,
      status,
      reason,
    });
  }
  return changed;
}

function repositoryKey(value: string | null): string | null {
  const key = value
    ?.trim()
    .replace(/^https:\/\/github\.com\//i, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
  return key && /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(key) ? key : null;
}

function soleRepositoryTarget(goal: string): string | undefined {
  const roots = new Set<string>();
  for (const match of goal.matchAll(
    /https:\/\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+[^\s<>"'()[\]「」『』、。]*/gi,
  )) {
    let url: URL;
    try {
      url = new URL(match[0].replace(/[.,;:]+$/, ""));
    } catch {
      continue;
    }
    if (url.hostname !== "github.com" || url.search || url.hash) continue;
    const root = repositoryKey(url.pathname.slice(1));
    if (root) roots.add(root);
  }
  return roots.size === 1 ? roots.values().next().value : undefined;
}

/**
 * A single GitHub repository-root URL in the goal declares the work target.
 * Document/PR links remain references. Suggest only projects already authorized for this caller.
 */
async function assertProjectRepository(
  db: D1Database,
  projectId: string,
  goal: string,
  permittedProjects: readonly string[],
) {
  const target = soleRepositoryTarget(goal);
  if (!target) return;
  const { results } = await db
    .prepare(
      "SELECT id,repo FROM projects WHERE status='active' AND id IN (SELECT value FROM json_each(?))",
    )
    .bind(JSON.stringify(permittedProjects))
    .all<{ id: string; repo: string | null }>();
  const selected = results.find((project) => project.id === projectId);
  if (!selected || repositoryKey(selected.repo) === target) return;
  const matches = results.filter((project) => repositoryKey(project.repo) === target);
  const suggested = matches.length === 1 ? matches[0]?.id : undefined;
  throw new ApiError(
    "project_repo_mismatch",
    suggested
      ? `The repository in the Worker goal belongs to a different project. Nothing was started. Retry with project_id=${suggested}.`
      : "The repository in the Worker goal does not match project_id. Nothing was started. Select a matching authorized project; do not request approval in this task.",
    { ...(suggested ? { suggested_project_id: suggested } : {}) },
  );
}

export async function submitExternalStart(
  env: Env,
  client: ExternalGrant,
  body: unknown,
  mcpOwner: string,
  binding?: Pick<
    ExistingTaskBinding,
    | "task_id"
    | "expected_updated_at"
    | "expires_at"
    | "source_request_id"
    | "source_lease_id"
    | "source_version"
  >,
) {
  const input = request.parse(body);
  checkBrief(input.acceptance);
  if (binding?.source_request_id && input.provider_id)
    throw new ApiError(
      "validation_failed",
      "引き継ぎ時は元の実行と同じ提供先を使用します。provider_id は省いてください",
    );
  const refusal = externalRefusal(client, input.project_id, input.kind ?? DEFAULT_RUNNER_KIND);
  if (refusal) throw new ApiError("forbidden", refusal);
  const db = env.DB;
  await assertProjectRepository(db, input.project_id, input.goal, client.projects);
  const serialized = JSON.stringify(input);
  const at = now();
  const insert = db
    .prepare(
      "INSERT INTO external_start_inbox(client_id,request_id,input,status,created_at,updated_at,mcp_owner) VALUES (?,?,?,'pending',?,?,?) ON CONFLICT(client_id,request_id) DO NOTHING",
    )
    .bind(client.id, input.request_id, serialized, at, at, mcpOwner);
  if (binding) {
    const run = await externalStartId(client.id, input.request_id);
    if (binding.source_request_id)
      await reusableSource(
        env,
        client,
        {
          ...binding,
          run_id: run,
          client_id: client.id,
          request_id: input.request_id,
          project_id: input.project_id,
          principal_id: mcpOwner,
        },
        input.kind ?? DEFAULT_RUNNER_KIND,
        input.host_id,
      );
    await db.batch([
      insert,
      db
        .prepare(
          `INSERT INTO mcp_existing_task_starts(run_id,client_id,request_id,task_id,project_id,principal_id,expected_updated_at,expires_at,source_request_id,source_lease_id,source_version)
       SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE changes()=1`,
        )
        .bind(
          run,
          client.id,
          input.request_id,
          binding.task_id,
          input.project_id,
          mcpOwner,
          binding.expected_updated_at,
          binding.expires_at,
          binding.source_request_id ?? null,
          binding.source_lease_id ?? null,
          binding.source_version ?? null,
        ),
    ]);
    const stored = await db
      .prepare(
        "SELECT task_id,expected_updated_at,principal_id,source_request_id,source_lease_id,source_version FROM mcp_existing_task_starts WHERE run_id=?",
      )
      .bind(run)
      .first<ExistingTaskBinding>();
    if (
      stored?.principal_id !== mcpOwner ||
      stored.task_id !== binding.task_id ||
      stored.expected_updated_at !== binding.expected_updated_at ||
      stored.source_request_id !== (binding.source_request_id ?? null) ||
      stored.source_lease_id !== (binding.source_lease_id ?? null) ||
      stored.source_version !== (binding.source_version ?? null)
    )
      throw new ApiError("already_exists", "既存タスクの起動依頼 ID が一致しません");
  } else {
    await insert.run();
    const bound = await db
      .prepare("SELECT 1 FROM mcp_existing_task_starts WHERE client_id=? AND request_id=?")
      .bind(client.id, input.request_id)
      .first();
    if (bound) throw notFound("start");
  }
  const row = await db
    .prepare(
      "SELECT input,status,mcp_owner FROM external_start_inbox WHERE client_id=? AND request_id=?",
    )
    .bind(client.id, input.request_id)
    .first<{ input: string; status: string; mcp_owner: string | null }>();
  if (row?.mcp_owner !== mcpOwner) throw notFound("start");
  if (row?.input !== serialized)
    throw new ApiError("already_exists", "同じ依頼 ID に別の内容が登録されています");
  return { request_id: input.request_id, status: row.status };
}

// 受付時の拒否と割り当て待ちは別。直近の Runner の判定だけを公開し、自由記述は渡さない。
// 同じブラウザのプロファイルを使う Muse は、前の依頼の送信が終わるまで割り当てない
async function museSubmitting(db: D1Database, agentId: string, key: string) {
  const busy = await db
    .prepare(
      `SELECT 1 FROM worker_starts s JOIN leases l ON l.id=s.lease_id JOIN agents a ON a.id=l.agent_id
       WHERE s.status='starting' AND s.request_id<>? AND a.kind='muse'
       AND json_extract(a.config,'$.control_host')=(SELECT json_extract(config,'$.control_host') FROM agents WHERE id=?)
       LIMIT 1`,
    )
    .bind(key, agentId)
    .first();
  return busy !== null;
}

/** 送信の順番待ちの Muse で、自分より先に送る依頼の数 */
async function museQueueAhead(db: D1Database, key: string) {
  const ahead = await db
    .prepare(
      `SELECT (SELECT count(*) FROM worker_starts s JOIN leases l ON l.id=s.lease_id JOIN agents a ON a.id=l.agent_id
         WHERE s.status='starting' AND a.kind='muse')
       + (SELECT count(*) FROM worker_starts q, worker_starts me
         WHERE me.request_id=? AND q.status='queued' AND q.reason='muse_profile_queue'
         AND (q.created_at<me.created_at OR (q.created_at=me.created_at AND q.request_id<me.request_id))) AS n`,
    )
    .bind(key)
    .first<{ n: number }>();
  return ahead?.n ?? 0;
}

const waitReasons = new Set([
  "unity_slots_full",
  "workload_memory_full",
  "muse_profile_queue",
  "pool_paused",
  "capacity_exceeded",
  "agent_disabled",
  "provider_disabled",
  "requirements_unmet",
  "host_disabled",
  "usage_exhausted",
  "project_busy",
  "project_archived",
  "task_changed",
]);
function waitReason(reason: string | null, kind: string) {
  if (!reason) return null;
  if (reason === `no_${kind}_candidate`) return "no_candidate";
  return waitReasons.has(reason) ? reason : "other";
}

export async function externalStartStatus(
  env: Env,
  client: ExternalGrant,
  key: string,
  project: string,
  mcpOwner: string,
) {
  const row = await env.DB.prepare(
    "SELECT input,status,reason,mcp_owner FROM external_start_inbox WHERE client_id=? AND request_id=?",
  )
    .bind(client.id, key)
    .first<{ input: string; status: string; reason: string | null; mcp_owner: string | null }>();
  const input = row ? readExternalBody(row.input) : null;
  if (
    !row ||
    !input ||
    row.mcp_owner !== mcpOwner ||
    input.project_id !== project ||
    externalRefusal(client, input.project_id, input.kind ?? DEFAULT_RUNNER_KIND)
  )
    throw notFound("start");
  const start =
    row.status === "accepted" ? await find(env.DB, await externalStartId(client.id, key)) : null;
  const owned = start?.requester === externalOwner(client.id) ? start : null;
  // 依頼者が指定済みのホストだけを照合する。Runner やブラウザの操作先とは区別する。
  const hostId = input.host_id;
  const confirmed =
    hostId &&
    owned?.lease_id &&
    (await env.DB.prepare(
      "SELECT 1 FROM leases WHERE id=? AND task_id=? AND project_id=? AND host_id=? AND json_extract(external_ref,'$.runner_request_id')=?",
    )
      .bind(owned.lease_id, owned.task_id, input.project_id, hostId, owned.request_id)
      .first());
  const approval =
    owned?.status === "held" ? await readApprovalObservation(env.DB, owned.request_id) : null;
  return {
    request_id: key,
    status: row.status,
    reason: row.reason,
    worker_status: owned?.status ?? null,
    ...(owned && input.kind === "muse" ? museLaunchIssue(view(owned)) : {}),
    ...(owned?.status === "queued"
      ? { wait_reason: waitReason(owned.reason, input.kind ?? DEFAULT_RUNNER_KIND) }
      : {}),
    ...(owned?.status === "queued" && owned.reason === "muse_profile_queue"
      ? { queue_ahead: await museQueueAhead(env.DB, owned.request_id) }
      : {}),
    ...(hostId ? { requested_host_id: hostId, host_confirmed: !!confirmed } : {}),
    ...(approval ? { pending_approval: approval } : {}),
    task_id: owned?.task_id ?? null,
  };
}

export async function ownedExternalRun(
  env: Env,
  client: ExternalGrant,
  owner: string,
  key: string,
  project: string,
) {
  const inbox = await env.DB.prepare(
    "SELECT input FROM external_start_inbox WHERE client_id=? AND request_id=? AND mcp_owner=? AND status='accepted'",
  )
    .bind(client.id, key, owner)
    .first<{ input: string }>();
  const input = inbox && readExternalBody(inbox.input);
  if (
    !input ||
    input.project_id !== project ||
    externalRefusal(client, project, input.kind ?? DEFAULT_RUNNER_KIND)
  )
    throw notFound("start");
  const row = await find(env.DB, await externalStartId(client.id, key));
  if (
    !row ||
    row.requester !== externalOwner(client.id) ||
    row.project_id !== project ||
    !row.lease_id ||
    row.project_status !== "active"
  )
    throw notFound("start");
  const lease = await env.DB.prepare(
    `SELECT l.id FROM leases l JOIN tasks t ON t.id=l.task_id JOIN projects p ON p.id=t.project_id
     WHERE l.id=? AND t.id=? AND t.project_id=? AND l.project_id=t.project_id AND p.status='active'
     AND json_extract(l.external_ref,'$.runner_request_id')=?`,
  )
    .bind(row.lease_id, row.task_id, project, row.request_id)
    .first();
  if (!lease) throw notFound("start");
  return view(row);
}

const fullQuery = (value: string | undefined) => value?.split(",").filter(Boolean) ?? [];

async function claim(
  env: Env,
  host: string,
  key: string,
  kinds: readonly string[],
  assigned: boolean,
  /** その台に、いま始める空きの無い重い作業 */
  full: readonly string[],
  missingOk = false,
) {
  const db = env.DB;
  const row = await find(db, key);
  if (!row) {
    if (missingOk) return null;
    throw notFound("start");
  }
  if (row.status !== "queued") return null;
  const { input, kind } = view(row);
  if (!isRunnerKind(kind) || (row.host_id && row.host_id !== host)) return null;
  if (input.host_id && input.host_id !== host) return null;
  const reject = async (reason: string) => {
    if (row.lease_id) await abortQueued(env, row, reason);
    else {
      const changed = await db
        .prepare(
          "UPDATE worker_starts SET status='failed',reason=?,updated_at=? WHERE request_id=? AND status='queued' AND version=?",
        )
        .bind(reason, now(), key, row.version)
        .run();
      if (changed.meta.changes) await notifyConsoleView(env);
    }
    return null;
  };
  const binding = await db
    .prepare("SELECT * FROM mcp_existing_task_starts WHERE run_id=?")
    .bind(key)
    .first<ExistingTaskBinding>();
  if (binding) {
    if (await existingTaskRefusal(env, binding, kind))
      return reject("existing_task_start_not_permitted");
    const stillOpen = await db
      .prepare(
        "SELECT 1 FROM tasks t WHERE id=? AND project_id=? AND updated_at=? AND status='open' AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.task_id=t.id AND l.status='active' AND l.id IS NOT ?)",
      )
      .bind(
        binding.task_id,
        binding.project_id,
        binding.expected_updated_at,
        binding.source_request_id ? row.lease_id : null,
      )
      .first();
    if (!stillOpen) return reject("task_changed");
  }
  if (!kinds.includes(kind)) {
    if (assigned && row.lease_id && row.host_id === host)
      return reject(`Runner（${host}）で ${kind} を使う設定がありません`);
    return null;
  }
  if (workerBriefRefusal(input.acceptance)) return reject("brief_conflict");
  if (row.lease_id) {
    if (row.host_id !== host) return null;
    const blocked =
      row.task_status === "cancelled"
        ? "task_cancelled"
        : row.task_status === "done" || row.project_id !== input.project_id
          ? "task_changed"
          : row.project_status === "archived"
            ? "project_archived"
            : null;
    if (blocked) return reject(blocked);
    // 予約した lease はすでに容量に数えている。起動権だけを一度渡す。
    const taken = await db
      .prepare(`UPDATE worker_starts SET status='starting',reason=NULL,updated_at=?
      WHERE request_id=? AND host_id=? AND lease_id=? AND status='queued' AND version=?
      AND EXISTS(SELECT 1 FROM leases l JOIN tasks t ON l.task_id=t.id JOIN projects p ON t.project_id=p.id
        WHERE l.id=worker_starts.lease_id AND l.status='active' AND t.id=worker_starts.task_id
        AND t.status NOT IN ('done','cancelled') AND p.status!='archived' AND p.id=l.project_id)
      AND NOT EXISTS (
        SELECT 1 FROM mcp_existing_task_starts b WHERE b.run_id=worker_starts.request_id
        AND (b.expires_at<=unixepoch('subsec')*1000 OR NOT EXISTS (
          SELECT 1 FROM tasks t JOIN worker_starts source ON source.lease_id=b.source_lease_id
          JOIN leases old ON old.id=source.lease_id AND old.status='released'
          WHERE t.id=b.task_id AND t.id=worker_starts.task_id AND t.project_id=b.project_id
          AND t.status='open' AND t.updated_at=b.expected_updated_at
          AND source.version=b.source_version AND source.status='finished'
          AND source.lease_id=worker_starts.previous_lease_id AND source.host_id=worker_starts.host_id
          AND old.project_id=b.project_id)))`)
      .bind(now(), key, host, row.lease_id, row.version)
      .run();
    if (!taken.meta.changes) return null;
    if (binding?.source_request_id) await recomputeTaskState(env, row.task_id);
    const start = view(await find(db, key));
    if (!row.previous_lease_id) return start;
    const previous = await db
      .prepare(
        "SELECT request_id,task_id,lease_id FROM worker_starts WHERE lease_id=? AND host_id=? AND status='finished'",
      )
      .bind(row.previous_lease_id, host)
      .first();
    return { ...start, previous };
  }
  const wait = async (reason: string) => {
    const updated = await db
      .prepare(
        "UPDATE worker_starts SET reason=?,updated_at=? WHERE request_id=? AND status='queued' AND reason IS NOT ?",
      )
      .bind(reason, now(), key, reason)
      .run();
    if (updated.meta.changes) await notifyConsoleView(env);
    return null;
  };
  if (row.task_status === "cancelled") return reject("task_cancelled");
  if (row.task_status !== "open" || row.project_id !== input.project_id)
    return wait("task_changed");
  const project = await db
    .prepare("SELECT config,status FROM projects WHERE id=?")
    .bind(row.project_id)
    .first<{ config: string; status: string }>();
  if (!project || project.status === "archived") return wait("project_archived");
  const requires = projectDefaultRequires(row.project_id, project.config);
  const hosts = await readyRunners(env, row.project_id);
  const choices = await computeCandidates(db, requires, row.project_id, hosts, {
    host,
    kind,
    providerId: input.provider_id,
  });
  const candidates = input.host_id
    ? choices.filter((candidate) => candidate.host_id === input.host_id)
    : choices;
  const candidate = candidates.find((c) => c.available);
  if (!candidate && candidates[0]) return wait(candidates[0].reason ?? `no_${kind}_candidate`);
  if (!candidate) {
    // 実行できない端末の問い合わせで、実行できる端末が付けた理由を上書きしない。
    const all = (await computeCandidates(db, requires, row.project_id, hosts)).filter(
      (c) => c.kind === kind && (!input.host_id || c.host_id === input.host_id),
    );
    if (all.some((c) => c.available)) return null;
    return wait(all[0]?.reason ?? `no_${kind}_candidate`);
  }
  // 途中の作業が残るフォルダでは起動前に断るので、ほかに始められるマシンがあれば譲る
  if (!input.host_id && candidate.host_id && hosts.unfinished.has(candidate.host_id)) {
    const others = await computeCandidates(db, requires, row.project_id, hosts);
    if (
      others.some(
        (c) =>
          c.available &&
          c.kind === kind &&
          c.host_id &&
          !hosts.unfinished.has(c.host_id) &&
          (!input.provider_id || c.provider_id === input.provider_id),
      )
    )
      return null;
  }
  // 引き受けてから断ると依頼元が出し直すことになるので、並ばせたまま次の問い合わせで空きを見る
  const noRoom = full.find((id) => requires.includes(`tool:${id}`));
  if (noRoom) return wait(workloadFullReason(noRoom));
  if (kind === "muse" && (await museSubmitting(db, candidate.agent_id, key)))
    return wait("muse_profile_queue");
  const leaseId = generateId("lease");
  const placement = {
    agentId: candidate.agent_id,
    providerId: candidate.provider_id,
    hostId: candidate.host_id,
  };
  const acquired = await tryAcquire(db, leaseId, placement, row.project_id, row.task_id, {
    requestId: key,
    host,
  });
  if (!acquired) return wait("project_busy");
  await recomputeTaskState(env, row.task_id);
  return view(await find(db, key));
}

function workerState(update: z.infer<typeof report>) {
  if (update.status === "running") return "working";
  if (update.status !== "held") return update.status;
  const state = update.result?.state;
  // 所有を確認できないプロセスは、入力すれば再開できるとは限らない。
  return state === "usage_limited" || state === "needs_input" ? state : "held";
}

function workerStatusFromStored(result: unknown) {
  const state = result && typeof result === "object" && "state" in result ? result.state : null;
  return state === "needs_input" || state === "usage_limited" ? state : "held";
}

async function abortQueued(env: Env, row: Row, reason: string) {
  if (!row.host_id || !row.lease_id) throw new ApiError("stale_base", "予約先がありません");
  return record(
    env,
    row.host_id,
    row.request_id,
    {
      lease_id: row.lease_id,
      version: row.version,
      status: "failed",
      reason,
    },
    true,
  );
}

async function record(
  env: Env,
  host: string,
  key: string,
  update: z.infer<typeof report>,
  abort = false,
) {
  const db = env.DB;
  const row = await find(db, key);
  if (!row) throw notFound("start");
  const previous = view(row);
  if ((row.control === "cancel" || row.task_status === "cancelled") && update.status === "finished")
    throw new ApiError("stale_base", "取り消した作業には停止確認が必要です");
  const terminal = update.status === "failed" || update.status === "finished";
  if (
    row.lease_id !== update.lease_id ||
    row.host_id !== host ||
    row.version !== update.version ||
    (abort ? row.status !== "queued" : !["starting", "running", "held"].includes(row.status))
  )
    throw new ApiError("stale_base", "起動依頼の所有者か状態が変わっています");
  if (
    ((update.status === "held" || update.status === "failed") && !update.reason) ||
    (update.status === "finished" &&
      (update.result?.lease_id !== row.lease_id ||
        update.result?.task_id !== row.task_id ||
        !["done", "blocked", "needs_input"].includes(String(update.result?.status)))) ||
    !validRunnerTarget(
      previous.kind,
      previous.external_ref,
      update.external_ref,
      update.status === "running",
    )
  )
    throw new ApiError("validation_failed", "状態に対応する理由、結果または起動先が必要です");
  const ref = JSON.stringify({
    ...previous.external_ref,
    ...update.external_ref,
    ...previous.branch_override,
    runner_request_id: key,
  });
  const nextResult = JSON.stringify(
    update.result
      ? Object.fromEntries(Object.entries(update.result).filter(([key]) => key !== "text_artifact"))
      : null,
  );
  // A Muse polling sample that changes no control-visible state must not
  // invalidate a client's exact run/lease version. Keep database writes
  // fenced by the observed row timestamp to reject overlapping reports.
  const observationOnly =
    previous.kind === "muse" &&
    row.status === "running" &&
    update.status === "running" &&
    row.task_status === "in_progress" &&
    row.control === null &&
    row.branch_override === null &&
    update.progress_observation !== undefined &&
    update.result === undefined &&
    (row.result === null || row.result === "null") &&
    row.reason === (update.reason ?? null) &&
    row.external_ref === ref;
  const currentTime = now();
  const ts =
    observationOnly && Date.parse(row.updated_at) >= Date.parse(currentTime)
      ? new Date(Date.parse(row.updated_at) + 1).toISOString()
      : currentTime;
  const guard = `request_id=? AND version=? AND lease_id=? AND host_id=? AND status=? AND updated_at=?${
    update.status === "finished"
      ? " AND EXISTS (SELECT 1 FROM leases AS owner WHERE owner.id=worker_starts.lease_id AND owner.instruction_pending=0)"
      : ""
  }`;
  const params = [key, row.version, update.lease_id, host, row.status, row.updated_at];
  const condition = `EXISTS (SELECT 1 FROM worker_starts WHERE ${guard})`;
  const event = (type: string, payload: unknown) =>
    db
      .prepare(`INSERT INTO events(task_id,lease_id,type,payload,created_at)
    SELECT ?,?,?,?,? WHERE ${condition}`)
      .bind(row.task_id, row.lease_id, type, JSON.stringify(payload), ts, ...params);
  const reason = update.reason ?? null;
  const state = workerState(update);
  const onlyActivity =
    update.status === "running" &&
    row.status === "running" &&
    row.reason === reason &&
    !!update.activity;
  const activity = update.activity;
  const text =
    activity?.activity_text !== undefined
      ? activityLine(activity.activity_text)
      : row.activity_text;
  const last = activity?.last_activity_at ?? row.last_activity_at;
  const schedule = terminal
    ? []
    : await retimeInstructions(db, update.lease_id, row.task_id, row.external_ref, ref, ts);
  // 終了報告の再送や古い監視結果で lease を二度返さないよう、出来事も同じ版に対して書く。
  const progress = mcpTaskProgress(
    env,
    condition,
    params,
    row,
    update.status === "running" && update.progress_observation === "confirmed_idle" && !row.control,
    row.last_activity_at,
    last,
    ts,
    update.progress_observations_continuous === true,
  );
  // 同じ値を SET すると索引の行まで書き直すため、変わった列だけを書く
  type Change = [string, string | number | null];
  const changed = (pairs: [string, unknown, string | number | null][]): Change[] =>
    pairs
      .filter(([, before, after]) => before !== after)
      .map(([column, , after]) => [column, after]);
  const leaseChanges = changed([
    ["external_ref", row.external_ref, ref],
    ["status", row.lease_status, terminal ? "released" : "active"],
    ["released_at", row.lease_released_at, terminal ? ts : null],
    ["release_reason", row.lease_release_reason, terminal ? reason : null],
    ["activity_text", row.activity_text, text],
    ["last_activity_at", row.last_activity_at, last],
  ]);
  const startChanges = changed([
    ["status", row.status, update.status],
    ["reason", row.reason, reason],
    ["result", row.result ?? "null", nextResult],
    [
      "control",
      row.control,
      row.control === "interrupt" && update.status === "running" ? null : row.control,
    ],
    [
      "previous_lease_id",
      row.previous_lease_id,
      row.status === "queued" ? null : row.previous_lease_id,
    ],
  ]);
  const unchangedRunning =
    update.status === "running" &&
    row.status === "running" &&
    leaseChanges.length === 0 &&
    startChanges.length === 0;
  // 取り消し中は updated_at が生存の印、停滞観測は再送を古い報告として退けるため、どちらも版を進める
  const skipWrites =
    unchangedRunning && row.control !== "cancel" && update.progress_observation === undefined;
  const leaseSet: Change[] = skipWrites ? [] : [...leaseChanges, ["updated_at", ts]];
  const startSet: Change[] = skipWrites
    ? []
    : [
        ...startChanges,
        ...(observationOnly ? [] : [["version", row.version + 1] as Change]),
        ["updated_at", ts],
      ];
  const updateStatement = (table: string, set: Change[], where: string, whereParams: unknown[]) =>
    db
      .prepare(
        `UPDATE ${table} SET ${set.map(([column]) => `${column}=?`).join(",")} WHERE ${where}`,
      )
      .bind(...set.map(([, value]) => value), ...whereParams);
  const results = await db.batch([
    ...progress,
    ...recordApprovalObservation(db, condition, params, row, key, previous.kind, update, ts),
    ...(update.status === "finished" && row.lease_id
      ? runnerDocumentStatements(
          db,
          update.result,
          row.input,
          row.task_id,
          row.project_id,
          row.lease_id,
          ts,
          condition,
          params,
        )
      : []),
    ...(leaseSet.length
      ? [updateStatement("leases", leaseSet, `id=? AND ${condition}`, [row.lease_id, ...params])]
      : []),
    ...schedule,
    ...(onlyActivity || skipWrites
      ? []
      : [
          event("worker.status", {
            state,
            source: "runner",
            request_id: key,
            report_status: update.status === "finished" ? update.result?.status : undefined,
          }),
        ]),
    ...(terminal
      ? [
          event("lease.released", {
            reason:
              update.status === "finished"
                ? null
                : reason === "task_cancelled" || reason === "cancelled"
                  ? "cancelled"
                  : reason === "stopped" && row.control === "close"
                    ? "stopped"
                    : "failed",
          }),
        ]
      : []),
    // 書く物が無い報告も、最後の文で所有者と状態が変わっていないことを確かめる
    ...(skipWrites
      ? [db.prepare(`SELECT 1 AS ok FROM worker_starts WHERE ${guard}`).bind(...params)]
      : [updateStatement("worker_starts", startSet, guard, params)]),
  ]);
  const lastResult = results.at(-1);
  if (skipWrites ? !lastResult?.results.length : !lastResult?.meta.changes)
    throw new ApiError("stale_base", "すでに更新されています");
  // Only the batch's event INSERT can request immediate delivery; duplicate/negative observations don't.
  if (progress.length === 2 && results[1]?.meta.changes) env.scheduleTaskEvent?.(row.task_id, ts);
  else if (
    row.status !== update.status ||
    (update.status === "held" && workerStatusFromStored(previous.result) !== state)
  )
    await scheduleMcpLifecycle(env, row.task_id, ts);
  if (!onlyActivity && !skipWrites) await recomputeTaskState(env, row.task_id);
  if (
    !skipWrites &&
    (schedule.length ||
      !onlyActivity ||
      text !== row.activity_text ||
      last !== row.last_activity_at)
  )
    await notifyConsoleView(env);
  return view(await find(db, key));
}

export const runnerControlBody = z.discriminatedUnion("action", [
  z.object({ lease_id: id, action: z.literal("cancel") }).strict(),
  z.object({ lease_id: id, action: z.literal("close") }).strict(),
  z.object({ lease_id: id, action: z.literal("interrupt") }).strict(),
  z.object({ lease_id: id, action: z.literal("reconnect") }).strict(),
  z
    .object({
      lease_id: id,
      action: z.literal("set_branch"),
      brief_branch: z.string().trim().min(1).max(1024),
      brief_pr: z.enum(["open", "none"]).optional(),
    })
    .strict(),
]);

export async function controlRunnerStart(
  env: Env,
  key: string,
  input: z.infer<typeof runnerControlBody>,
  fence?: { version: number; project: string },
) {
  const db = env.DB;
  const row = await find(db, key);
  if (!row) throw notFound("start");
  if (fence && (row.version !== fence.version || row.project_id !== fence.project))
    throw new ApiError("stale_base", "Runner の状態が変わりました。再度確認してください");
  if (row.lease_id !== input.lease_id)
    throw new ApiError("stale_base", "起動依頼と lease が一致しません");
  if (row.status === "failed" || row.status === "finished") {
    if (fence) throw new ApiError("stale_base", "終了した作業は変更できません");
    if (input.action !== "set_branch") return view(row);
    throw new ApiError("stale_base", "終了した作業のブランチは変更できません");
  }
  if (input.action === "cancel" && row.status === "queued")
    return abortQueued(env, row, "cancelled");
  if (input.action === "interrupt" && !canInterruptRunner(view(row)))
    throw new ApiError("validation_failed", "この Worker は現在の処理だけを止められません");
  if (row.control === input.action) return view(row);
  if (row.control === "cancel") throw new ApiError("stale_base", "停止を確認しています");
  const ts = now();
  const guard = `request_id=? AND lease_id=? AND version=? AND status=?${
    fence
      ? ` AND EXISTS (SELECT 1 FROM tasks t JOIN projects p ON p.id=t.project_id
          JOIN leases l ON l.task_id=t.id AND l.project_id=t.project_id
          WHERE t.id=worker_starts.task_id AND p.id=? AND p.status='active'
          AND l.id=worker_starts.lease_id AND l.status='active'
          AND json_extract(l.external_ref,'$.runner_request_id')=worker_starts.request_id)`
      : ""
  }`;
  const params = [key, input.lease_id, row.version, row.status, ...(fence ? [fence.project] : [])];
  const updates: D1PreparedStatement[] = [];
  if (input.action === "reconnect") {
    // 再接続は起動結果が不明な会話だけ。制御や入力待ちの結果を上書きしない。
    if (!fence || !museLaunchIssue(view(row)).can_reconnect || row.task_status === "cancelled")
      throw new ApiError("validation_failed", "この依頼は再接続できません");
    updates.push(
      db
        .prepare(`UPDATE worker_starts SET result=?,version=version+1,updated_at=? WHERE ${guard}
      AND control IS NULL AND (result IS NULL OR result='null')`)
        .bind(JSON.stringify({ reconnect_requested: true }), ts, ...params),
    );
  } else if (input.action === "set_branch") {
    const patch = JSON.stringify({ brief_branch: input.brief_branch, brief_pr: input.brief_pr });
    updates.push(
      db
        .prepare(`UPDATE leases SET external_ref=json_patch(external_ref,?),updated_at=?
      WHERE id=? AND status='active' AND EXISTS(SELECT 1 FROM worker_starts WHERE ${guard})`)
        .bind(patch, ts, input.lease_id, ...params),
      db
        .prepare(`UPDATE worker_starts SET branch_override=?,
      version=version+1,updated_at=? WHERE ${guard}`)
        .bind(patch, ts, ...params),
    );
  } else {
    if (input.action === "cancel")
      updates.push(
        db
          .prepare(`UPDATE leases SET instruction_closed=1,updated_at=?
        WHERE id=? AND status='active' AND EXISTS(SELECT 1 FROM worker_starts WHERE ${guard})`)
          .bind(ts, input.lease_id, ...params),
      );
    updates.push(
      db
        .prepare(`UPDATE worker_starts SET control=?,version=version+1,updated_at=? WHERE ${guard}`)
        .bind(input.action, ts, ...params),
    );
  }
  const results = await db.batch(updates);
  if (!results.at(-1)?.meta.changes)
    throw new ApiError("stale_base", "Runner の状態が変わりました。再度確認してください");
  await notifyConsoleView(env);
  return view(await find(db, key));
}

export function startRoutes() {
  const app = new Hono<{ Bindings: Env; Variables: HubVariables }>();
  app.get("/starts/:key", async (c) => {
    return c.json(view(await find(c.env.DB, c.req.param("key"))));
  });
  app.post("/starts/:key/control", async (c) =>
    c.json(
      await controlRunnerStart(
        c.env,
        c.req.param("key"),
        runnerControlBody.parse(await c.req.json()),
      ),
    ),
  );
  app.use("/runner/:host/*", async (c, next) => {
    const principal = c.get("principal");
    const host = c.req.param("host");
    if (
      !host ||
      !(await isAuthorizedRunner(c.env, host)) ||
      !(
        principal.kind === "hub_token" ||
        (principal.kind === "connection_key" &&
          principal.role === "runner" &&
          principal.device === host) ||
        (principal.kind === "relay_token" &&
          principal.host === host &&
          (await runnerKeyMatches(c.env, host, null)))
      )
    )
      throw new ApiError("forbidden", "指定された Runner だけが操作できます");
    return next();
  });
  app.get("/runner/:host/poll", async (c) => {
    const db = c.env.DB;
    // 許可が設定されている場合だけ、Runner の取得時に外部受付を確認する。
    if (c.env.EXTERNAL_START_CLIENTS || c.env.MCP_ACCESS_OPERATOR)
      await admitExternalStarts(c.env, false);
    const kinds = JSON.stringify(supported(c.req.query("kinds")));
    // 設定を失っても担当済みの作業と未送信の終了報告は同じホストに残る。
    const assigned = c.req.query("assigned") === "all";
    const owned = await db
      .prepare(
        `${select} WHERE s.host_id=? AND s.status IN ('starting','running','held') AND (?=1 OR ${supportedSql})`,
      )
      .bind(c.req.param("host"), Number(assigned), DEFAULT_RUNNER_KIND, kinds)
      .all<Row>();
    const paged = c.req.query("queue_page") === "1";
    const rawCursor = paged ? c.req.query("queue_cursor") : undefined;
    let cursor: z.infer<typeof queueCursor> | undefined;
    if (rawCursor !== undefined) {
      const parsed = queueCursor.safeParse(rawCursor.length <= 146 ? rawCursor.split(",") : null);
      if (!parsed.success)
        throw new ApiError("validation_failed", "Runner queue cursor is invalid");
      cursor = parsed.data;
    }
    // Bound each sweep to the original snapshot time so later arrivals cannot prevent wrapping.
    const through = cursor?.[0] ?? now();
    const window = paged ? " AND updated_at<=? " : "";
    const after = cursor ? " AND (updated_at,request_id)>(?,?) " : "";
    const queued = await db
      .prepare(
        `SELECT request_id,updated_at FROM worker_starts s WHERE status='queued' AND (host_id IS NULL OR host_id=?)
          AND (json_extract(s.input,'$.host_id') IS NULL OR json_extract(s.input,'$.host_id')=?)
          AND ((?=1 AND host_id IS NOT NULL) OR ${supportedSql}) ${window} ${after}
          ORDER BY updated_at,request_id LIMIT ${paged ? CLAIM_LIMIT + 1 : CLAIM_LIMIT}`,
      )
      .bind(
        c.req.param("host"),
        c.req.param("host"),
        Number(assigned),
        DEFAULT_RUNNER_KIND,
        kinds,
        ...(paged ? [through] : []),
        ...(cursor ? [cursor[1], cursor[2]] : []),
      )
      .all<{ request_id: string; updated_at: string }>();
    const page = queued.results.slice(0, CLAIM_LIMIT);
    const last = page.at(-1);
    const restart = await restartForPoll(c.env, c.req.param("host"), c.req.query("started_at"));
    return c.json({
      restart,
      ...(assigned ? { all_assigned: true } : {}),
      owned: owned.results.map(view),
      queued: page.map((r) => r.request_id),
      claim_batch: true,
      ...(paged
        ? {
            queue_cursor_next:
              last && queued.results.length > CLAIM_LIMIT
                ? [through, last.updated_at, last.request_id].join(",")
                : null,
          }
        : {}),
    });
  });
  app.post(
    "/runner/:host/claim-batch",
    bodyLimit({
      maxSize: 2048,
      onError: () => {
        throw new ApiError("payload_too_large", "Runner claim batch exceeds 2 KiB");
      },
    }),
    async (c) => {
      const body = await c.req.json().catch(() => {
        throw new ApiError("validation_failed", "Runner claim batch must be JSON");
      });
      const { keys } = claimBatch.parse(body);
      const host = c.req.param("host");
      const kinds = supported(c.req.query("kinds"));
      const assigned = c.req.query("assigned") === "all" && c.req.query("kinds") !== undefined;
      const full = fullQuery(c.req.query("full"));
      for (const [index, key] of [...new Set(keys)].entries()) {
        const start = await claim(c.env, host, key, kinds, assigned, full, true);
        // The runner records each grant before asking for the next one.
        if (start) return c.json({ start, examined: index + 1 });
      }
      return c.json({ start: null, examined: new Set(keys).size });
    },
  );
  app.post("/runner/:host/restarts/:id", async (c) =>
    c.json(
      await reportHostRestart(
        c.env,
        c.req.param("host"),
        c.req.param("id"),
        restartReport.parse(await c.req.json()),
      ),
    ),
  );
  app.post("/runner/:host/:key/claim", async (c) =>
    c.json({
      start: await claim(
        c.env,
        c.req.param("host"),
        c.req.param("key"),
        supported(c.req.query("kinds")),
        c.req.query("assigned") === "all" && c.req.query("kinds") !== undefined,
        fullQuery(c.req.query("full")),
      ),
    }),
  );
  app.post("/runner/:host/:key/report", async (c) =>
    c.json(
      await record(
        c.env,
        c.req.param("host"),
        c.req.param("key"),
        report.parse(await c.req.json()),
      ),
    ),
  );
  return app;
}
