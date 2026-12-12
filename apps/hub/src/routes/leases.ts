// leases と候補 (6.5, 6.6, 6.7, 6.8)。資源の制約は lease の取得でだけ強制する (C-04)。
// 配り先はエージェントと台の 2 つから計算し、Claude API は提供先 (providers) ごとに開く。
// executors の影の行は配り先の計算には使わない (lease の executor_id の参照先としてだけ残す)
import {
  agentFitHostIds,
  agentFitsHost,
  generateId,
  leaseCreateSchema,
  leasePatchSchema,
  leaseReleaseSchema,
  providerKeyLabel,
  satisfiesAll,
  workerLabels,
} from "@quartetto/core";
import { resolveAdapterKind, workerOperations } from "@quartetto/core/pure/worker-profile";
import { Hono } from "hono";
import { addEvent, now, pageParams, pageResult, parseJson, stringifyJson } from "../db/helpers.js";
import type { Env } from "../env.js";
import { ApiError, notFound } from "../errors.js";
import { recomputeTaskState } from "../task-state.js";
import type { ProviderRow } from "./agents-hosts.js";
import { poolActive } from "./registry.js";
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
  provider_id?: string | null;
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
  provider_id: r.provider_id ?? null,
  host_id: r.host_id ?? null,
});

export async function getLease(db: D1Database, id: string): Promise<LeaseRow> {
  const row = await db.prepare("SELECT * FROM leases WHERE id = ?").bind(id).first<LeaseRow>();
  if (!row) throw notFound("lease");
  return row;
}

interface AgentRowFull {
  id: string;
  kind: string;
  name: string;
  pool_id: string | null;
  needs: string;
  abilities: string;
  max_concurrency: number | null;
  config: string;
  enabled: number;
  sort_order: number;
}

interface PlacementAgent {
  id: string;
  kind: string;
  name: string;
  pool_id: string | null;
  needs: string[];
  abilities: string[];
  max_concurrency: number | null;
  config: Record<string, unknown>;
  enabled: boolean;
  sort_order: number;
  /** 台を渡されなくても動ける (操作する場所を自分で持つ Muse)。ほかのエージェントは組める台でだけ動く */
  hostless: boolean;
}

interface PlacementHost {
  start: string;
  id: string;
  labels: string[];
  config: Record<string, unknown>;
  enabled: boolean;
  sort_order: number;
}

interface PoolInfo {
  capacity: number | null;
  paused_until: string | null;
  active: number;
}

interface PlacementTables {
  agents: PlacementAgent[];
  hosts: PlacementHost[];
  providers: ProviderRow[];
  pools: Map<string, PoolInfo>;
  agentActive: Map<string, number>;
  providerActive: Map<string, number>;
}

const toPlacementAgent = (a: AgentRowFull): PlacementAgent => {
  const config = parseJson<Record<string, unknown>>(a.config, {});
  return {
    id: a.id,
    kind: a.kind,
    name: a.name,
    pool_id: a.pool_id,
    needs: parseJson<string[]>(a.needs, []),
    abilities: parseJson<string[]>(a.abilities, []),
    max_concurrency: a.max_concurrency,
    config,
    enabled: a.enabled === 1,
    sort_order: a.sort_order,
    hostless: typeof config.control_host === "string",
  };
};

/** 配り先を計算するためのエージェント・台・提供先・枠。どれも数行なので 1 回ずつまとめて引く */
async function loadPlacementTables(db: D1Database): Promise<PlacementTables> {
  const [agentRows, hostRows, providerRows, poolRows, agentCounts, providerCounts] =
    await Promise.all([
      db.prepare("SELECT * FROM agents ORDER BY sort_order, id").all<AgentRowFull>(),
      db
        .prepare(
          "SELECT id, start, labels, config, enabled, sort_order FROM hosts ORDER BY sort_order, id",
        )
        .all<{
          id: string;
          start: string;
          labels: string;
          config: string;
          enabled: number;
          sort_order: number;
        }>(),
      db.prepare("SELECT * FROM providers ORDER BY sort_order, id").all<ProviderRow>(),
      db
        .prepare("SELECT id, capacity, paused_until FROM pools")
        .all<{ id: string; capacity: number | null; paused_until: string | null }>(),
      db
        .prepare(
          "SELECT agent_id AS id, COUNT(*) AS n FROM leases WHERE status = 'active' AND agent_id IS NOT NULL GROUP BY agent_id",
        )
        .all<{ id: string; n: number }>(),
      db
        .prepare(
          "SELECT provider_id AS id, COUNT(*) AS n FROM leases WHERE status = 'active' AND provider_id IS NOT NULL GROUP BY provider_id",
        )
        .all<{ id: string; n: number }>(),
    ]);
  const pools = new Map<string, PoolInfo>();
  for (const pool of poolRows.results) {
    pools.set(pool.id, {
      capacity: pool.capacity,
      paused_until: pool.paused_until,
      active: await poolActive(db, pool.id),
    });
  }
  return {
    agents: agentRows.results.map(toPlacementAgent),
    hosts: hostRows.results.map((h) => ({
      start: h.start,
      id: h.id,
      labels: parseJson<string[]>(h.labels, []),
      config: parseJson<Record<string, unknown>>(h.config, {}),
      enabled: h.enabled === 1,
      sort_order: h.sort_order,
    })),
    providers: providerRows.results,
    pools,
    agentActive: new Map(agentCounts.results.map((r) => [r.id, r.n])),
    providerActive: new Map(providerCounts.results.map((r) => [r.id, r.n])),
  };
}

/** エージェント (提供先があればその鍵も) が組める台。Conductor は relay_host の台だけ */
function fitHosts(
  agent: PlacementAgent,
  hosts: PlacementHost[],
  provider: ProviderRow | null,
): PlacementHost[] {
  const enabled = hosts.filter((h) => h.enabled);
  if (agent.kind === "conductor") {
    const ids = new Set(agentFitHostIds(agent, hosts));
    return hosts.filter((h) => ids.has(h.id));
  }
  const needs = provider ? [...agent.needs, providerKeyLabel(provider.api_key_file)] : agent.needs;
  return enabled.filter((h) => agentFitsHost({ needs }, h));
}

interface Placement {
  hostId: string | null;
  labels: string[];
  hostSortOrder: number | null;
}

function placementsFor(
  agent: PlacementAgent,
  hosts: PlacementHost[],
  provider: ProviderRow | null,
): Placement[] {
  const fit = fitHosts(agent, hosts, provider);
  if (agent.kind === "conductor" && fit.length === 0) {
    // relay_host の台が使わない・無いときも、Conductor の候補はその台で出す (台の決まりは受けない)
    const relay = agent.config.relay_host;
    if (typeof relay === "string" && relay) {
      return [{ hostId: relay, labels: workerLabels(agent, null), hostSortOrder: null }];
    }
    return [];
  }
  return [
    ...(agent.hostless
      ? [{ hostId: null, labels: workerLabels(agent, null), hostSortOrder: null }]
      : []),
    ...fit.map((h) => ({
      hostId: h.id,
      labels: workerLabels(agent, h),
      hostSortOrder: h.sort_order,
    })),
  ];
}

export interface Candidate {
  operations: ReturnType<typeof workerOperations>;
  /** 互換: 旧い実行先の id。提供先は claude-api / claude-api-<提供先>、ほかはエージェント id */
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
  /** 優先の順: エージェントの sort_order */
  agent_sort_order: number;
  /** 優先の順: 提供先の sort_order (提供先の無い候補は null) */
  provider_sort_order: number | null;
  /** 優先の順: 台の sort_order (台なしは null で、同じエージェント・提供先の中では先) */
  host_sort_order: number | null;
  pool_active: number;
  pool_capacity: number | null;
  pool_paused_until: string | null;
  agent_id: string;
  provider_id: string | null;
  host_id: string | null;
  agent_active: number;
  agent_max: number | null;
  provider_active: number | null;
  provider_max: number | null;
}

// Conductor の作業の lease は台で新しく何も起こさないので、台の空きにも同じプロジェクトにも数えない
const HOLDS_HOST =
  "l.host_id = h.id AND l.status = 'active' AND NOT EXISTS (SELECT 1 FROM agents ca WHERE ca.id = l.agent_id AND ca.kind = 'conductor')";

/** 台の決まり (使う／使わない・同時に動かせる数・1 台で同じプロジェクトを 1 つ) で断る理由 */
async function hostBlock(
  db: D1Database,
  agentKind: string,
  hostId: string | null,
  projectId: string,
): Promise<ApiError | null> {
  if (!hostId || agentKind === "conductor") return null;
  const host = await db
    .prepare("SELECT id, enabled, max_concurrency, one_lease_per_project FROM hosts WHERE id = ?")
    .bind(hostId)
    .first<{
      id: string;
      enabled: number;
      max_concurrency: number | null;
      one_lease_per_project: number;
    }>();
  if (!host) return notFound("host");
  if (host.enabled !== 1) return new ApiError("host_disabled", `host ${hostId} is disabled`);
  const { results: holding } = await db
    .prepare(`SELECT l.id, l.project_id FROM leases l, hosts h WHERE h.id = ? AND ${HOLDS_HOST}`)
    .bind(hostId)
    .all<{ id: string; project_id: string }>();
  if (host.max_concurrency !== null && holding.length >= host.max_concurrency) {
    return new ApiError("capacity_exceeded", "host is at capacity", {
      host: { id: hostId, active: holding.length, max: host.max_concurrency },
    });
  }
  const busy = host.one_lease_per_project === 1 && holding.find((l) => l.project_id === projectId);
  if (busy) {
    return new ApiError("project_busy", "this host already runs this project", {
      lease_id: busy.id,
      host_id: hostId,
    });
  }
  return null;
}

/** 枠・上限・使う／使わないで断る理由。提供先の枠と上限はエージェントのものと同じように効かせる */
function agentProviderReason(
  tables: PlacementTables,
  agent: PlacementAgent,
  provider: ProviderRow | null,
): string | null {
  const poolReason = (poolId: string | null): string | null => {
    if (!poolId) return null;
    const pool = tables.pools.get(poolId);
    if (!pool) return null;
    if (pool.paused_until && pool.paused_until > now()) return "pool_paused";
    if (pool.capacity !== null && pool.active >= pool.capacity) return "capacity_exceeded";
    return null;
  };
  if (provider) {
    const paused = poolReason(provider.pool_id);
    if (paused === "pool_paused") return paused;
    const active = tables.providerActive.get(provider.id) ?? 0;
    if (provider.max_concurrency !== null && active >= provider.max_concurrency) {
      return "capacity_exceeded";
    }
    if (paused) return paused;
  }
  const agentPool = poolReason(agent.pool_id);
  if (agentPool) return agentPool;
  if (!agent.enabled) return "agent_disabled";
  const agentActive = tables.agentActive.get(agent.id) ?? 0;
  if (agent.max_concurrency !== null && agentActive >= agent.max_concurrency) {
    return "capacity_exceeded";
  }
  if (provider && provider.enabled !== 1) return "provider_disabled";
  return null;
}

/** 候補: エージェントを台ごとに開き、Claude API は提供先ごとに開いて、空き状況と理由を付けて返す */
export async function computeCandidates(
  db: D1Database,
  requires: string[],
  projectId: string,
): Promise<Candidate[]> {
  const tables = await loadPlacementTables(db);
  const candidates: Candidate[] = [];
  const push = async (
    agent: PlacementAgent,
    provider: ProviderRow | null,
    placement: Placement,
    fixedReason: string | null,
  ) => {
    const reason =
      fixedReason ??
      agentProviderReason(tables, agent, provider) ??
      (await hostBlock(db, agent.kind, placement.hostId, projectId))?.code ??
      null;
    const poolId = provider?.pool_id ?? agent.pool_id;
    const pool = poolId ? tables.pools.get(poolId) : undefined;
    const agentActive = tables.agentActive.get(agent.id) ?? 0;
    const providerActive = provider ? (tables.providerActive.get(provider.id) ?? 0) : null;
    const start = tables.hosts.find((h) => h.id === placement.hostId)?.start;
    const adapter = resolveAdapterKind(agent.kind, agent.kind, start);
    candidates.push({
      operations: workerOperations(
        adapter,
        provider ? { base_url: provider.base_url, model: provider.model } : agent.config,
      ),
      executor_id: provider
        ? provider.id === "anthropic"
          ? "claude-api"
          : `claude-api-${provider.id}`
        : agent.id,
      kind: agent.kind,
      name: provider?.name ?? agent.name,
      pool_id: poolId,
      capabilities: placement.labels,
      available: reason === null,
      reason,
      executor_active: providerActive ?? agentActive,
      executor_max: provider?.max_concurrency ?? agent.max_concurrency,
      sort_order: provider?.sort_order ?? agent.sort_order,
      agent_sort_order: agent.sort_order,
      provider_sort_order: provider?.sort_order ?? null,
      host_sort_order: placement.hostSortOrder,
      pool_active: pool?.active ?? 0,
      pool_capacity: pool?.capacity ?? null,
      pool_paused_until: pool?.paused_until ?? null,
      agent_id: agent.id,
      provider_id: provider?.id ?? null,
      host_id: placement.hostId,
      agent_active: agentActive,
      agent_max: agent.max_concurrency,
      provider_active: providerActive,
      provider_max: provider?.max_concurrency ?? null,
    });
  };

  for (const agent of tables.agents) {
    if (agent.kind === "claude-api") {
      if (tables.providers.length === 0) {
        const placement: Placement = {
          hostId: null,
          labels: workerLabels(agent, null),
          hostSortOrder: null,
        };
        if (satisfiesAll(placement.labels, requires)) {
          await push(agent, null, placement, "requirements_unmet");
        }
        continue;
      }
      for (const provider of tables.providers) {
        const placements = placementsFor(agent, tables.hosts, provider).filter((pl) =>
          satisfiesAll(pl.labels, requires),
        );
        if (placements.length === 0) {
          // 鍵を持つ台が無い提供先も、理由付きで 1 件出す (使う／使わないと鍵の置き場所が見える)
          const placement: Placement = {
            hostId: null,
            labels: workerLabels(agent, null),
            hostSortOrder: null,
          };
          if (satisfiesAll(placement.labels, requires)) {
            await push(
              agent,
              provider,
              placement,
              provider.enabled === 1 ? "requirements_unmet" : null,
            );
          }
          continue;
        }
        for (const placement of placements) await push(agent, provider, placement, null);
      }
      continue;
    }
    const placements = placementsFor(agent, tables.hosts, null).filter((pl) =>
      satisfiesAll(pl.labels, requires),
    );
    for (const placement of placements) await push(agent, null, placement, null);
  }
  // 並び: (1) 今すぐ取れるもの (2) エージェントの優先の順 (3) 提供先の優先の順
  // (4) 台の優先の順 (台なしは同じエージェント・提供先の中で先) (5) id 昇順
  candidates.sort((a, b) => {
    if (a.available !== b.available) return a.available ? -1 : 1;
    if (a.agent_sort_order !== b.agent_sort_order) return a.agent_sort_order - b.agent_sort_order;
    const providerA = a.provider_sort_order ?? Number.NEGATIVE_INFINITY;
    const providerB = b.provider_sort_order ?? Number.NEGATIVE_INFINITY;
    if (providerA !== providerB) return providerA - providerB;
    const hostA = a.host_sort_order ?? Number.NEGATIVE_INFINITY;
    const hostB = b.host_sort_order ?? Number.NEGATIVE_INFINITY;
    if (hostA !== hostB) return hostA - hostB;
    if (a.agent_id !== b.agent_id) return a.agent_id < b.agent_id ? -1 : 1;
    if ((a.provider_id ?? "") !== (b.provider_id ?? "")) {
      return (a.provider_id ?? "") < (b.provider_id ?? "") ? -1 : 1;
    }
    if ((a.host_id ?? "") === (b.host_id ?? "")) return 0;
    return (a.host_id ?? "") < (b.host_id ?? "") ? -1 : 1;
  });
  return candidates;
}

const POOL_OK = (poolExpr: string) => `(${poolExpr} IS NULL OR EXISTS (
  SELECT 1 FROM pools p WHERE p.id = ${poolExpr}
    AND COALESCE(p.paused_until, '') <= ?
    AND (p.capacity IS NULL
         OR (SELECT COUNT(DISTINCT l.id) FROM leases l
             LEFT JOIN agents la ON la.id = l.agent_id
             LEFT JOIN providers lp ON lp.id = l.provider_id
             WHERE l.status = 'active' AND (la.pool_id = p.id OR lp.pool_id = p.id)) < p.capacity)))`;

/**
 * 条件をすべて含む 1 つの INSERT。0 行なら取得できなかったということ。
 * lease の executor_id は影の行への参照として残るので、無ければエージェントから作る
 * (新しいエージェントを 1 行足すだけで lease が取れるようにするため)
 */
async function tryAcquire(
  db: D1Database,
  leaseId: string,
  agentId: string,
  providerId: string | null,
  projectId: string,
  taskId: string | null,
  hostId: string | null,
): Promise<boolean> {
  const ts = now();
  await db
    .prepare(
      `INSERT INTO executors (id, kind, name, pool_id, capabilities, max_concurrency, config, enabled, sort_order, agent_id, host_id, created_at, updated_at)
       SELECT id, kind, name, pool_id, abilities, max_concurrency, '{"one_lease_per_project":false}', 1, sort_order, id, NULL, ?, ?
       FROM agents WHERE id = ?
       ON CONFLICT(id) DO UPDATE SET agent_id = COALESCE(executors.agent_id, excluded.agent_id)`,
    )
    .bind(ts, ts, agentId)
    .run();
  const result = await db
    .prepare(
      `INSERT INTO leases (id, executor_id, agent_id, provider_id, host_id, project_id, task_id, status, external_ref, acquired_at, updated_at)
       SELECT ?, a.id, a.id, ?, ?, ?, ?, 'active', '{}', ?, ?
       FROM agents a
       WHERE a.id = ?
         AND a.enabled = 1
         AND (a.max_concurrency IS NULL
              OR (SELECT COUNT(*) FROM leases l WHERE l.agent_id = a.id AND l.status = 'active') < a.max_concurrency)
         AND ${POOL_OK("a.pool_id")}
         AND ((a.kind = 'claude-api') = (? IS NOT NULL))
         AND (? IS NULL OR EXISTS (
              SELECT 1 FROM providers pr
              WHERE pr.id = ? AND pr.enabled = 1
                AND (pr.max_concurrency IS NULL
                     OR (SELECT COUNT(*) FROM leases l WHERE l.provider_id = pr.id AND l.status = 'active') < pr.max_concurrency)
                AND ${POOL_OK("pr.pool_id")}))
         AND (? IS NULL
              OR a.kind = 'conductor'
              OR EXISTS (
                SELECT 1 FROM hosts h
                WHERE h.id = ? AND h.enabled = 1
                  AND (h.max_concurrency IS NULL
                       OR (SELECT COUNT(*) FROM leases l WHERE ${HOLDS_HOST}) < h.max_concurrency)
                  AND (h.one_lease_per_project = 0
                       OR NOT EXISTS (SELECT 1 FROM leases l WHERE ${HOLDS_HOST} AND l.project_id = ?))))`,
    )
    .bind(
      leaseId,
      providerId,
      hostId,
      projectId,
      taskId,
      ts,
      ts,
      agentId,
      ts,
      providerId,
      providerId,
      providerId,
      ts,
      hostId,
      hostId,
      projectId,
    )
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** 取得できなかった原因を調べて返す */
async function diagnoseFailure(
  db: D1Database,
  agentId: string,
  providerId: string | null,
  projectId: string,
  hostId: string | null,
): Promise<ApiError> {
  const agent = await db
    .prepare("SELECT * FROM agents WHERE id = ?")
    .bind(agentId)
    .first<AgentRowFull>();
  if (!agent) throw notFound("agent");
  const provider = providerId
    ? await db.prepare("SELECT * FROM providers WHERE id = ?").bind(providerId).first<ProviderRow>()
    : null;
  if (providerId && !provider) throw notFound("provider");
  const poolBlock = async (poolId: string | null): Promise<ApiError | null> => {
    if (!poolId) return null;
    const pool = await db
      .prepare("SELECT capacity, paused_until FROM pools WHERE id = ?")
      .bind(poolId)
      .first<{ capacity: number | null; paused_until: string | null }>();
    if (pool?.paused_until && pool.paused_until > now()) {
      return new ApiError("pool_paused", `pool ${poolId} is paused`, {
        paused_until: pool.paused_until,
      });
    }
    if (pool && pool.capacity !== null && (await poolActive(db, poolId)) >= pool.capacity) {
      return new ApiError("capacity_exceeded", "pool is at capacity", {
        pool: { active: await poolActive(db, poolId), capacity: pool.capacity, id: poolId },
      });
    }
    return null;
  };
  if (provider) {
    const blocked = await poolBlock(provider.pool_id);
    if (blocked) return blocked;
    if (provider.max_concurrency !== null) {
      const row = await db
        .prepare("SELECT COUNT(*) AS n FROM leases WHERE provider_id = ? AND status = 'active'")
        .bind(provider.id)
        .first<{ n: number }>();
      if ((row?.n ?? 0) >= provider.max_concurrency) {
        return new ApiError("capacity_exceeded", "provider is at capacity", {
          provider: { id: provider.id, active: row?.n ?? 0, max: provider.max_concurrency },
        });
      }
    }
    if (provider.enabled !== 1) {
      return new ApiError("provider_disabled", `provider ${provider.id} is disabled`);
    }
  }
  const agentPool = await poolBlock(agent.pool_id);
  if (agentPool) return agentPool;
  if (agent.enabled !== 1) return new ApiError("agent_disabled", `agent ${agentId} is disabled`);
  if (agent.max_concurrency !== null) {
    const row = await db
      .prepare("SELECT COUNT(*) AS n FROM leases WHERE agent_id = ? AND status = 'active'")
      .bind(agentId)
      .first<{ n: number }>();
    if ((row?.n ?? 0) >= agent.max_concurrency) {
      return new ApiError("capacity_exceeded", "agent is at capacity", {
        agent: { id: agentId, active: row?.n ?? 0, max: agent.max_concurrency },
      });
    }
  }
  if (agent.kind === "claude-api" && !provider) {
    return new ApiError("requirements_unmet", "no provider for the Claude API agent", {
      agent_id: agentId,
    });
  }
  const blocked = await hostBlock(db, agent.kind, hostId, projectId);
  if (blocked) return blocked;
  return new ApiError("capacity_exceeded", "no free slot", {});
}

/** 台を渡すときは、台が使えて、エージェント (と提供先の鍵) が台に要るものを台が出すこと */
async function assertHostFits(
  db: D1Database,
  agent: PlacementAgent,
  provider: ProviderRow | null,
  hostId: string,
): Promise<void> {
  const host = await db
    .prepare("SELECT id, start, enabled, labels, config FROM hosts WHERE id = ?")
    .bind(hostId)
    .first<{ id: string; start: string; enabled: number; labels: string; config: string }>();
  if (!host) throw notFound("host");
  if (host.enabled !== 1) throw new ApiError("host_disabled", `host ${hostId} is disabled`);
  const placementHost: PlacementHost = {
    start: host.start,
    id: host.id,
    labels: parseJson<string[]>(host.labels, []),
    config: parseJson<Record<string, unknown>>(host.config, {}),
    enabled: true,
    sort_order: 0,
  };
  if (!fitHosts(agent, [placementHost], provider).some((h) => h.id === hostId)) {
    const needs = provider
      ? [...agent.needs, providerKeyLabel(provider.api_key_file)]
      : agent.needs;
    throw new ApiError("requirements_unmet", `agent ${agent.id} cannot run on host ${hostId}`, {
      needs,
      labels: placementHost.labels,
    });
  }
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

    // 指定の読み替え。executor_id は互換で、提供元エージェントの id は提供先に読み替える
    let agentId = input.agent_id ?? null;
    let providerId = input.provider_id ?? null;
    let hostId = input.host_id ?? null;
    if (input.executor_id) {
      if (agentId || providerId) {
        throw new ApiError(
          "validation_failed",
          "executor_id は agent_id / provider_id と一緒に渡さない",
          {
            issues: ["executor_id: agent_id / provider_id と重なる"],
          },
        );
      }
      const legacy = input.executor_id;
      const providerCandidate =
        legacy === "claude-api"
          ? "anthropic"
          : legacy.startsWith("claude-api-")
            ? legacy.slice("claude-api-".length)
            : null;
      const provider = providerCandidate
        ? await db
            .prepare("SELECT id FROM providers WHERE id = ?")
            .bind(providerCandidate)
            .first<{ id: string }>()
        : null;
      if (provider) {
        agentId = "claude-api";
        providerId = provider.id;
      } else {
        const shadow = await db
          .prepare("SELECT agent_id, host_id FROM executors WHERE id = ?")
          .bind(legacy)
          .first<{ agent_id: string | null; host_id: string | null }>();
        // 互換: 影の行に台が決まっていたら、その台で取る
        if (!hostId && shadow?.host_id) hostId = shadow.host_id;
        const agent = await db
          .prepare("SELECT id FROM agents WHERE id = ?")
          .bind(shadow?.agent_id ?? legacy)
          .first<{ id: string }>();
        if (!agent) throw notFound("executor");
        agentId = agent.id;
      }
    }
    if (providerId && !agentId) agentId = "claude-api";
    if (hostId && !agentId) {
      throw new ApiError("validation_failed", "host_id は agent_id と一緒に渡す", {
        issues: ["host_id: agent_id が要る"],
      });
    }

    const acquireFor = async (candidate: Candidate): Promise<LeaseRow> => {
      const leaseId = generateId("lease");
      const ok = await tryAcquire(
        db,
        leaseId,
        candidate.agent_id,
        candidate.provider_id,
        input.project_id,
        input.task_id ?? null,
        candidate.host_id,
      );
      if (!ok) {
        throw await diagnoseFailure(
          db,
          candidate.agent_id,
          candidate.provider_id,
          input.project_id,
          candidate.host_id,
        );
      }
      // L-06: 取得のたびにイベントを記録する
      await addEvent(db, { taskId: input.task_id ?? null, leaseId }, "lease.acquired", {
        executor_id: candidate.agent_id,
        agent_id: candidate.agent_id,
        provider_id: candidate.provider_id,
        host_id: candidate.host_id,
        project_id: input.project_id,
      });
      await recomputeTaskState(c.env, input.task_id);
      return getLease(db, leaseId);
    };

    const candidates = await computeCandidates(db, requires, input.project_id);
    let targets = candidates;
    if (agentId) {
      const agentRow = await db
        .prepare("SELECT * FROM agents WHERE id = ?")
        .bind(agentId)
        .first<AgentRowFull>();
      if (!agentRow) throw notFound("agent");
      const agent = toPlacementAgent(agentRow);
      let provider: ProviderRow | null = null;
      if (providerId) {
        provider =
          (await db
            .prepare("SELECT * FROM providers WHERE id = ?")
            .bind(providerId)
            .first<ProviderRow>()) ?? null;
        if (!provider) throw notFound("provider");
        if (agent.kind !== "claude-api") {
          throw new ApiError(
            "validation_failed",
            "provider_id は Claude API エージェントにだけ渡す",
            {
              issues: ["provider_id: claude-api 以外のエージェント"],
            },
          );
        }
      }
      if (hostId) await assertHostFits(db, agent, provider, hostId);
      targets = candidates.filter(
        (candidate) =>
          candidate.agent_id === agentId &&
          (!providerId || candidate.provider_id === providerId) &&
          // 台なしで動けるエージェント (Muse) は、台を渡されなければ台なしで照らす
          // (台に入るのは渡された台だけ。access_policy の決まり)
          (hostId ? candidate.host_id === hostId : !agent.hostless || candidate.host_id === null),
      );
      if (targets.length === 0) {
        throw new ApiError("requirements_unmet", "no candidate for this agent satisfies requires", {
          requires,
          agent_id: agentId,
          provider_id: providerId,
          host_id: hostId,
        });
      }
    }

    const failures: Record<string, string> = {};
    for (const candidate of targets) {
      try {
        return c.json(leaseOut(await acquireFor(candidate)), 201);
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        if (targets.length === 1) throw err;
        const key = candidate.host_id
          ? `${candidate.executor_id}@${candidate.host_id}`
          : candidate.executor_id;
        failures[key] = err.code;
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
    for (const key of [
      "status",
      "executor_id",
      "agent_id",
      "provider_id",
      "host_id",
      "project_id",
      "task_id",
    ] as const) {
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
