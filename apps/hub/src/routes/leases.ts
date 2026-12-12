// leases と候補 (6.5, 6.6, 6.7, 6.8)。資源の制約は lease の取得でだけ強制する (C-04)
import {
  agentFitsHost,
  generateId,
  leaseCreateSchema,
  leasePatchSchema,
  leaseReleaseSchema,
  satisfiesAll,
  workerLabels,
} from "@quartetto/core";
import { resolveAdapterKind, workerOperations } from "@quartetto/core/pure/worker-profile";
import { Hono } from "hono";
import { addEvent, now, pageParams, pageResult, parseJson, stringifyJson } from "../db/helpers.js";
import type { Env } from "../env.js";
import { ApiError, notFound } from "../errors.js";
import { capacities, diagnoseFailure, tryAcquire } from "../lease-capacity.js";
import { recomputeTaskState } from "../task-state.js";
import { getTask } from "./tasks.js";

export interface LeaseRow {
  id: string;
  executor_id: string;
  project_id: string;
  task_id: string | null;
  status: string;
  external_ref: string;
  acquired_at: string;
  updated_at: string;
  released_at: string | null;
  release_reason: string | null;
  activity_text?: string | null;
  last_activity_at?: string | null;
  agent_id?: string | null;
  host_id?: string | null;
}

export const leaseOut = (r: LeaseRow) => ({
  id: r.id,
  executor_id: r.executor_id,
  project_id: r.project_id,
  task_id: r.task_id,
  status: r.status,
  external_ref: parseJson(r.external_ref, {}),
  acquired_at: r.acquired_at,
  updated_at: r.updated_at,
  released_at: r.released_at,
  release_reason: r.release_reason,
  activity_text: r.activity_text ?? null,
  last_activity_at: r.last_activity_at ?? null,
  agent_id: r.agent_id ?? null,
  host_id: r.host_id ?? null,
});

export async function getLease(db: D1Database, id: string): Promise<LeaseRow> {
  const row = await db.prepare("SELECT * FROM leases WHERE id = ?").bind(id).first<LeaseRow>();
  if (!row) throw notFound("lease");
  return row;
}

interface ExecutorRowFull {
  id: string;
  kind: string;
  name: string;
  pool_id: string | null;
  capabilities: string;
  max_concurrency: number | null;
  config: string;
  enabled: number;
  sort_order: number;
  agent_id?: string | null;
  host_id?: string | null;
}

/** 台の決まっていないエージェントに台を渡すときは、台が使えて、エージェントが台に要るものを台が出すこと */
async function assertHostFits(db: D1Database, ex: ExecutorRowFull, hostId: string): Promise<void> {
  if (ex.host_id && ex.host_id !== hostId) {
    throw new ApiError(
      "validation_failed",
      `executor ${ex.id} のホストは ${ex.host_id} に固定されています`,
      {
        issues: ["host_id: 実行先に設定されたホストと一致しません"],
      },
    );
  }
  const host = await db
    .prepare("SELECT enabled, labels FROM hosts WHERE id = ?")
    .bind(hostId)
    .first<{ enabled: number; labels: string }>();
  if (!host) throw notFound("host");
  if (host.enabled !== 1) throw new ApiError("host_disabled", `host ${hostId} is disabled`);
  const agent = ex.agent_id
    ? await db
        .prepare("SELECT needs FROM agents WHERE id = ?")
        .bind(ex.agent_id)
        .first<{ needs: string }>()
    : null;
  const needs = parseJson<string[]>(agent?.needs ?? "[]", []);
  const labels = parseJson<string[]>(host.labels, []);
  if (!agentFitsHost({ needs }, { labels })) {
    throw new ApiError("requirements_unmet", `agent ${ex.agent_id} cannot run on host ${hostId}`, {
      needs,
      labels,
    });
  }
}

interface PlacementAgent {
  kind: string;
  config: Record<string, unknown>;
  needs: string[];
  abilities: string[];
  sort_order: number;
  /** 台を渡されなくても動ける (操作する場所を自分で持つ Muse)。ほかのエージェントは組める台でだけ動く */
  hostless: boolean;
}

interface PlacementHost {
  start: string;
  id: string;
  labels: string[];
  sort_order: number;
}

/** 実行先の行が、どのホストで何を出す Worker になるか。エージェントの行は要るものを出す使える台ごとに開き、台なしで動けるエージェントは台なしも足す */
function placementsFor(
  ex: ExecutorRowFull,
  agents: Map<string, PlacementAgent>,
  hosts: PlacementHost[],
): { hostId: string | null; labels: string[]; hostSortOrder: number | null }[] {
  if (!ex.agent_id) {
    const host = ex.host_id ? (hosts.find((h) => h.id === ex.host_id) ?? null) : null;
    return [
      {
        hostId: ex.host_id ?? null,
        labels: parseJson<string[]>(ex.capabilities, []),
        hostSortOrder: host?.sort_order ?? null,
      },
    ];
  }
  const agent = agents.get(ex.agent_id);
  if (!agent) return [];
  if (ex.host_id) {
    const host = hosts.find((h) => h.id === ex.host_id) ?? null;
    return [
      {
        hostId: ex.host_id,
        labels: workerLabels(agent, host),
        hostSortOrder: host?.sort_order ?? null,
      },
    ];
  }
  return [
    ...(agent.hostless
      ? [{ hostId: null, labels: workerLabels(agent, null), hostSortOrder: null }]
      : []),
    ...hosts
      .filter((h) => agentFitsHost(agent, h))
      .map((h) => ({ hostId: h.id, labels: workerLabels(agent, h), hostSortOrder: h.sort_order })),
  ];
}

/** 配り先を計算するためのエージェントと使える台。どちらも数行なので 1 回ずつまとめて引く */
async function loadPlacementTables(
  db: D1Database,
): Promise<{ agents: Map<string, PlacementAgent>; hosts: PlacementHost[] }> {
  const { results: agentRows } = await db
    .prepare("SELECT id, kind, needs, abilities, config, sort_order FROM agents")
    .all<{
      id: string;
      kind: string;
      needs: string;
      abilities: string;
      config: string;
      sort_order: number;
    }>();
  const { results: hostRows } = await db
    .prepare(
      "SELECT id, start, labels, sort_order FROM hosts WHERE enabled = 1 ORDER BY sort_order, id",
    )
    .all<{ id: string; start: string; labels: string; sort_order: number }>();
  return {
    agents: new Map(
      agentRows.map((a) => {
        const config = parseJson<Record<string, unknown>>(a.config, {});
        return [
          a.id,
          {
            kind: a.kind,
            config,
            needs: parseJson<string[]>(a.needs, []),
            abilities: parseJson<string[]>(a.abilities, []),
            sort_order: a.sort_order,
            hostless: typeof config.control_host === "string",
          },
        ] as const;
      }),
    ),
    hosts: hostRows.map((h) => ({
      id: h.id,
      start: h.start,
      labels: parseJson<string[]>(h.labels, []),
      sort_order: h.sort_order,
    })),
  };
}

export interface Candidate {
  operations: ReturnType<typeof workerOperations>;
  executor_id: string;
  kind: string;
  name: string;
  pool_id: string | null;
  capabilities: string[];
  available: boolean;
  reason: string | null;
  executor_active: number;
  executor_max: number | null;
  sort_order: number;
  /** 優先の順: エージェントの sort_order (エージェントの無い行は null で後ろ) */
  agent_sort_order: number | null;
  /** 優先の順: 台の sort_order (台なしは null で、同じエージェントの中では先) */
  host_sort_order: number | null;
  pool_active: number;
  pool_capacity: number | null;
  pool_paused_until: string | null;
  agent_id: string | null;
  host_id: string | null;
}

/** 6.7 の候補: enabled の実行先の行を台ごとの Worker に開き、requires をすべて満たすものに空き状況と理由を付けて返す */
export async function computeCandidates(
  db: D1Database,
  requires: string[],
  projectId: string,
): Promise<Candidate[]> {
  const { results } = await db
    .prepare("SELECT * FROM executors WHERE enabled = 1 ORDER BY id")
    .all<ExecutorRowFull>();
  const tables = await loadPlacementTables(db);
  const candidates: Candidate[] = [];
  const options = results.flatMap((ex) =>
    placementsFor(ex, tables.agents, tables.hosts)
      .filter((p) => satisfiesAll(p.labels, requires))
      .map((placement) => ({ ex, placement })),
  );
  const rows = await capacities(
    db,
    projectId,
    options.map(({ ex, placement }) => ({ executorId: ex.id, hostId: placement.hostId })),
  );
  for (const {
    position,
    error,
    executor_active,
    pool_active,
    pool_capacity,
    pool_paused_until,
  } of rows) {
    const option = options[position];
    if (!option) continue;
    const { ex, placement } = option;
    const config = parseJson<Record<string, unknown>>(ex.config, {});
    const placementReason = error?.code ?? null;
    const agent = ex.agent_id ? tables.agents.get(ex.agent_id) : undefined;
    const start = tables.hosts.find((host) => host.id === placement.hostId)?.start;
    const adapter = resolveAdapterKind(ex.kind, agent?.kind, start);
    candidates.push({
      operations: workerOperations(adapter, agent?.config ?? config),
      executor_id: ex.id,
      kind: ex.kind,
      name: ex.name,
      pool_id: ex.pool_id,
      capabilities: placement.labels,
      available: placementReason === null,
      reason: placementReason,
      executor_active,
      executor_max: ex.max_concurrency,
      sort_order: ex.sort_order,
      agent_sort_order: agent?.sort_order ?? null,
      host_sort_order: placement.hostSortOrder,
      pool_active,
      pool_capacity,
      pool_paused_until,
      agent_id: ex.agent_id ?? null,
      host_id: placement.hostId,
    });
  }
  // M-03: (1) 今すぐ取れるもの (2) エージェントの優先の順 (agents.sort_order)
  // (3) 台の優先の順 (hosts.sort_order。台なしは同じエージェントの中で先) (4) id 昇順。
  // executors.sort_order は並びに使わない。エージェントの無い行はエージェントの順の後ろに置く
  candidates.sort((a, b) => {
    if (a.available !== b.available) return a.available ? -1 : 1;
    const agentA = a.agent_sort_order ?? Number.POSITIVE_INFINITY;
    const agentB = b.agent_sort_order ?? Number.POSITIVE_INFINITY;
    if (agentA !== agentB) return agentA - agentB;
    const hostA = a.host_sort_order ?? Number.NEGATIVE_INFINITY;
    const hostB = b.host_sort_order ?? Number.NEGATIVE_INFINITY;
    if (hostA !== hostB) return hostA - hostB;
    if (a.executor_id !== b.executor_id) return a.executor_id < b.executor_id ? -1 : 1;
    if ((a.host_id ?? "") === (b.host_id ?? "")) return 0;
    return (a.host_id ?? "") < (b.host_id ?? "") ? -1 : 1;
  });
  return candidates;
}

/**
 * projects.config.default_requires (PJ-04)。requires を渡さない lease はこれを使う。
 * 値が無いプロジェクトは補わずに誤りにする (config の登録で必須)
 */
function projectDefaultRequires(projectId: string, configText: string): string[] {
  const value = parseJson<{ default_requires?: unknown }>(configText, {}).default_requires;
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw new ApiError(
      "validation_failed",
      `project ${projectId} has no config.default_requires; register it with qt_project_put`,
      { missing: ["config.default_requires"], project_id: projectId },
    );
  }
  return value;
}

export function leaseRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  // 候補 (6.7)
  app.get("/candidates", async (c) => {
    const url = new URL(c.req.url);
    const projectId = url.searchParams.get("project_id") ?? "";
    const requiresParam = url.searchParams.get("requires");
    let requires: string[];
    if (requiresParam !== null) {
      // requires= (空) は「条件なし」を明示したもの
      requires = requiresParam.split(",").filter(Boolean);
    } else {
      if (!projectId) {
        throw new ApiError("validation_failed", "candidates requires: requires or project_id", {
          missing: ["requires"],
        });
      }
      const project = await c.env.DB.prepare("SELECT config FROM projects WHERE id = ?")
        .bind(projectId)
        .first<{ config: string }>();
      if (!project) throw notFound("project");
      requires = projectDefaultRequires(projectId, project.config);
    }
    const candidates = await computeCandidates(c.env.DB, requires, projectId);
    return c.json({ candidates });
  });

  // lease の取得 (L-01, L-02, L-03)
  app.post("/leases", async (c) => {
    const input = leaseCreateSchema.parse(await c.req.json());
    const db = c.env.DB;
    const project = await db
      .prepare("SELECT config, status FROM projects WHERE id = ?")
      .bind(input.project_id)
      .first<{ config: string; status?: string }>();
    if (!project) throw notFound("project");
    // PJ-02 / C-02: archived のプロジェクトには新しい lease を発行しない
    if (project.status === "archived") {
      throw new ApiError("project_archived", "project is archived");
    }
    if (input.task_id) await getTask(db, input.task_id);
    const requires = input.requires ?? projectDefaultRequires(input.project_id, project.config);

    const acquireFor = async (executorId: string, hostId: string | null): Promise<LeaseRow> => {
      const leaseId = generateId("lease");
      const ok = await tryAcquire(
        db,
        leaseId,
        executorId,
        input.project_id,
        input.task_id ?? null,
        hostId,
      );
      if (!ok) throw await diagnoseFailure(db, executorId, input.project_id, hostId);
      // L-06: 取得のたびにイベントを記録する
      await addEvent(db, { taskId: input.task_id ?? null, leaseId }, "lease.acquired", {
        executor_id: executorId,
        project_id: input.project_id,
      });
      await recomputeTaskState(c.env, input.task_id);
      return getLease(db, leaseId);
    };

    if (input.host_id && !input.executor_id) {
      throw new ApiError("validation_failed", "host_id は executor_id と一緒に渡す", {
        issues: ["host_id: executor_id が要る"],
      });
    }

    if (input.executor_id) {
      const ex = await db
        .prepare("SELECT * FROM executors WHERE id = ?")
        .bind(input.executor_id)
        .first<ExecutorRowFull>();
      if (!ex) throw notFound("executor");
      if (ex.enabled !== 1) {
        throw new ApiError("executor_disabled", `executor ${input.executor_id} is disabled`);
      }
      if (input.host_id) await assertHostFits(db, ex, input.host_id);
      const tables = await loadPlacementTables(db);
      const agent = ex.agent_id ? tables.agents.get(ex.agent_id) : undefined;
      if (agent && !agent.hostless && !ex.host_id && !input.host_id) {
        // 台の要るエージェントに台を渡されなければ、条件を満たす組める台を並び順に試す
        const placements = placementsFor(ex, tables.agents, tables.hosts).filter((p) =>
          satisfiesAll(p.labels, requires),
        );
        if (placements.length === 0) {
          throw new ApiError("requirements_unmet", "no host for this agent satisfies requires", {
            requires,
            agent_id: ex.agent_id,
          });
        }
        const failures: Record<string, string> = {};
        for (const placement of placements) {
          try {
            return c.json(leaseOut(await acquireFor(ex.id, placement.hostId)), 201);
          } catch (err) {
            if (!(err instanceof ApiError)) throw err;
            failures[`${ex.id}@${placement.hostId}`] = err.code;
          }
        }
        throw new ApiError("no_executor_available", "no host could take the lease", {
          reasons: failures,
        });
      }
      // C-01: 能力ラベルの条件は INSERT の前にアプリ側で確かめる (L-03)。台の決まらないエージェントは渡された台で照らす
      const hostId = ex.host_id ?? input.host_id ?? null;
      const capabilities =
        placementsFor(ex, tables.agents, tables.hosts).find((p) => p.hostId === hostId)?.labels ??
        [];
      if (!satisfiesAll(capabilities, requires)) {
        throw new ApiError("requirements_unmet", "executor does not satisfy requires", {
          requires,
          capabilities,
          host_id: hostId,
        });
      }
      return c.json(leaseOut(await acquireFor(input.executor_id, input.host_id ?? null)), 201);
    }

    // executor_id を省くと候補を並び順に試す (L-02)。全滅なら C-03
    const candidates = await computeCandidates(db, requires, input.project_id);
    const failures: Record<string, string> = {};
    for (const candidate of candidates) {
      try {
        return c.json(leaseOut(await acquireFor(candidate.executor_id, candidate.host_id)), 201);
      } catch (err) {
        if (err instanceof ApiError) {
          const key = candidate.host_id
            ? `${candidate.executor_id}@${candidate.host_id}`
            : candidate.executor_id;
          failures[key] = err.code;
          continue;
        }
        throw err;
      }
    }
    throw new ApiError("no_executor_available", "no executor could take the lease", {
      reasons: failures,
    });
  });

  app.get("/leases", async (c) => {
    const url = new URL(c.req.url);
    const conditions: string[] = [];
    const binds: unknown[] = [];
    for (const key of ["status", "executor_id", "project_id", "task_id"] as const) {
      const value = url.searchParams.get(key);
      if (value) {
        conditions.push(`${key} = ?`);
        binds.push(value);
      }
    }
    const { limit, offset } = pageParams(url);
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const { results } = await c.env.DB.prepare(
      `SELECT * FROM leases ${where} ORDER BY acquired_at DESC LIMIT ? OFFSET ?`,
    )
      .bind(...binds, limit, offset)
      .all<LeaseRow>();
    return c.json(pageResult(results.map(leaseOut), limit, offset));
  });

  app.get("/leases/:id", async (c) =>
    c.json(leaseOut(await getLease(c.env.DB, c.req.param("id")))),
  );

  // external_ref は浅いマージ。返した lease は 409 (6.8)
  app.patch("/leases/:id", async (c) => {
    const db = c.env.DB;
    const lease = await getLease(db, c.req.param("id"));
    if (lease.status === "released") {
      throw new ApiError("lease_released", "lease was already released");
    }
    const input = leasePatchSchema.parse(await c.req.json());
    if (input.task_id) await getTask(db, input.task_id);
    const mergedRef = {
      ...parseJson<Record<string, unknown>>(lease.external_ref, {}),
      ...(input.external_ref_patch ?? {}),
    };
    // activity_text / last_activity_at は指定されたときだけ更新する (1文・値2つだけなので D1 の上限に影響しない)
    await db
      .prepare(
        "UPDATE leases SET external_ref = ?, task_id = ?, activity_text = ?, last_activity_at = ?, updated_at = ? WHERE id = ?",
      )
      .bind(
        stringifyJson(mergedRef),
        input.task_id !== undefined ? input.task_id : lease.task_id,
        input.activity_text !== undefined ? input.activity_text : (lease.activity_text ?? null),
        input.last_activity_at !== undefined
          ? input.last_activity_at
          : (lease.last_activity_at ?? null),
        now(),
        lease.id,
      )
      .run();
    return c.json(leaseOut(await getLease(db, lease.id)));
  });

  // lease の返却 (L-04)。すでに返していれば何もせず 200
  app.post("/leases/:id/release", async (c) => {
    const db = c.env.DB;
    const lease = await getLease(db, c.req.param("id"));
    const input = leaseReleaseSchema.parse(await c.req.json().catch(() => ({})));
    if (lease.status === "released") return c.json(leaseOut(lease));
    const ts = now();
    await db
      .prepare(
        "UPDATE leases SET status = 'released', released_at = ?, release_reason = ?, updated_at = ? WHERE id = ?",
      )
      .bind(ts, input.reason ?? null, ts, lease.id)
      .run();
    await addEvent(db, { taskId: lease.task_id, leaseId: lease.id }, "lease.released", {
      reason: input.reason ?? null,
    });
    await recomputeTaskState(c.env, lease.task_id);
    return c.json(leaseOut(await getLease(db, lease.id)));
  });

  return app;
}
