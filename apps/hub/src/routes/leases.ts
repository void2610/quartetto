// leases と候補 (6.5, 6.6, 6.7, 6.8)。資源の制約は lease の取得でだけ強制する (C-04)。
// 配り先はエージェントと台の 2 つから計算し、Claude API は提供先 (providers) ごとに開く。
import {
  agentFitHostIds,
  agentFitsHost,
  generateId,
  leaseCreateSchema,
  leasePatchSchema,
  leaseReleaseSchema,
  providerKeyLabel,
  satisfiesAll,
  workerDispatchSchema,
  workerLabels,
} from "@quartetto/core";
import { agentPoolId, runsWithoutHost, usesApiProvider } from "@quartetto/core/pure/agent-catalog";
import { activityLine } from "@quartetto/core/pure/console";
import { sharesConductorPool } from "@quartetto/core/pure/worker-guard";
import {
  isRunnerKind,
  resolveAdapterKind,
  runnerAdapterKind,
  workerOperations,
} from "@quartetto/core/pure/worker-profile";
import { runnerProfile } from "@quartetto/core/pure/worker-target";
import { type Context, Hono } from "hono";
import { rememberWait } from "../conductor-monitor.js";
import { notifyConsoleView } from "../console-inbox.js";
import { addEvent, now, pageParams, pageResult, parseJson, stringifyJson } from "../db/helpers.js";
import { delegation, exhausted, isBusy } from "../delegation.js";
import type { Env, HubVariables } from "../env.js";
import { ApiError, notFound } from "../errors.js";
import { type Capacity, capacities, diagnoseFailure, tryAcquire } from "../lease-capacity.js";
import { usesProviderSql } from "../pool-sql.js";
import { type RunnerSelection, readyRunners, runnerHostFor } from "../runner-hosts.js";
import { recomputeTaskState } from "../task-state.js";
import { assertWorkerAdmission } from "../worker-admission.js";
import { assertStartAllowed, checkBrief } from "../worker-guard.js";
import { retimeInstructions } from "../worker-instructions.js";
import type { ProviderRow } from "./agents-hosts.js";
import { type TaskRow, getTask, openSymptoms, taskOut } from "./tasks.js";

export interface LeaseRow {
  id: string;
  project_id: string;
  task_id: string | null;
  status: string;
  external_ref: string;
  acquired_at: string;
  updated_at: string;
  released_at: string | null;
  release_reason: string | null;
  instruction_revision?: number;
  instruction_pending?: number;
  instruction_closed?: number;
  activity_text?: string | null;
  last_activity_at?: string | null;
  agent_id?: string | null;
  provider_id?: string | null;
  host_id?: string | null;
}

export const leaseOut = (r: LeaseRow) => ({
  id: r.id,
  project_id: r.project_id,
  task_id: r.task_id,
  status: r.status,
  external_ref: parseJson(r.external_ref, {}),
  acquired_at: r.acquired_at,
  updated_at: r.updated_at,
  released_at: r.released_at,
  release_reason: r.release_reason,
  instruction_revision: r.instruction_revision ?? 0,
  instruction_pending: r.instruction_pending ?? 0,
  instruction_closed: r.instruction_closed === 1,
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
  is_primary: number;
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
  is_primary: boolean;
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

interface PlacementTables {
  agents: PlacementAgent[];
  hosts: PlacementHost[];
  providers: ProviderRow[];
}

const toPlacementAgent = (a: AgentRowFull): PlacementAgent => {
  const config = parseJson<Record<string, unknown>>(a.config, {});
  return {
    is_primary: a.is_primary === 1,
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
    hostless: runsWithoutHost(a.kind, config),
  };
};

/** 配り先を計算するためのエージェント・ホスト・提供先。空きは lease-capacity の集約 SQL でまとめて読む */
async function loadPlacementTables(db: D1Database): Promise<PlacementTables> {
  const [agentRows, hostRows, providerRows] = await Promise.all([
    db.prepare("SELECT * FROM dispatch_agents ORDER BY sort_order, id").all<AgentRowFull>(),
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
  ]);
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
  // 旧Claudeクラウドは終了済み。履歴の読み取りは残すが、新規候補・明示指定は通さない。
  return enabled.filter(
    (h) =>
      resolveAdapterKind(agent.kind, agent.kind, h.start) !== "claude-cloud" &&
      agentFitsHost({ needs }, h),
  );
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
  agent_pool_id?: string | null;
  operations: ReturnType<typeof workerOperations>;
  kind: string;
  name: string;
  pool_id: string | null;
  is_primary: boolean;
  capabilities: string[];
  available: boolean;
  reason: string | null;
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

/** 候補: エージェントを台ごとに開き、Claude API は提供先ごとに開いて、空き状況と理由を付けて返す */
export async function computeCandidates(
  db: D1Database,
  requires: string[],
  projectId: string,
  runners?: RunnerSelection,
  claim?: { host: string; kind: string; providerId?: string },
): Promise<Candidate[]> {
  const tables = await loadPlacementTables(db);
  const candidates: Candidate[] = [];
  const nowMs = Date.now();
  const options: {
    agent: PlacementAgent;
    provider: ProviderRow | null;
    placement: Placement;
    fixedReason: string | null;
  }[] = [];
  const push = async (
    agent: PlacementAgent,
    provider: ProviderRow | null,
    placement: Placement,
    fixedReason: string | null,
  ) => {
    const runner = runners
      ? runnerHostFor(runners, { host_id: placement.hostId, kind: agent.kind })
      : null;
    if (runners && !runner) return;
    // Compute lease capacity only for placements the requesting runner could claim.
    if (
      claim &&
      (runner !== claim.host ||
        agent.kind !== claim.kind ||
        (claim.providerId && provider?.id !== claim.providerId))
    )
      return;
    options.push({ agent, provider, placement, fixedReason });
  };
  const build = (
    agent: PlacementAgent,
    provider: ProviderRow | null,
    placement: Placement,
    blocked: string | null,
    row: Capacity,
  ) => {
    const poolId = row.provider_pool_id ?? row.agent_pool_id;
    const pool = provider?.pool_id
      ? {
          active: row.provider_pool_active,
          capacity: row.provider_pool_capacity,
          paused_until: row.provider_pool_paused_until,
        }
      : row.agent_pool_id
        ? {
            active: row.agent_pool_active,
            capacity: row.agent_pool_capacity,
            paused_until: row.agent_pool_paused_until,
          }
        : undefined;
    const agentActive = row.agent_active;
    const providerActive = provider ? (row.provider_active ?? 0) : null;
    const start = tables.hosts.find((h) => h.id === placement.hostId)?.start;
    const adapter =
      runners && isRunnerKind(agent.kind)
        ? runnerAdapterKind(agent.kind)
        : resolveAdapterKind(agent.kind, agent.kind, start);
    let reason = blocked;
    if (!agent.enabled) reason = "agent_disabled";
    else if (provider && !provider.enabled) reason = "provider_disabled";
    else if (exhausted(row.agent_usage, nowMs) || exhausted(row.provider_usage, nowMs))
      reason = "usage_exhausted";
    candidates.push({
      is_primary: agent.is_primary,
      operations: workerOperations(
        adapter,
        provider ? { base_url: provider.base_url, model: provider.model } : agent.config,
      ),
      kind: agent.kind,
      name: provider?.name ?? agent.name,
      pool_id: poolId,
      ...(provider?.pool_id ? { agent_pool_id: agentPoolId(agent) } : {}),
      capabilities: placement.labels,
      available: reason === null,
      reason,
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
    if (usesApiProvider(agent.kind)) {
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
  const rows = await capacities(
    db,
    projectId,
    options.map(({ agent, provider, placement }) => ({
      agentId: agent.id,
      providerId: provider?.id ?? null,
      hostId: placement.hostId,
      exclusive: !!runners,
    })),
  );
  for (const row of rows) {
    const option = options[row.position];
    if (option)
      build(
        option.agent,
        option.provider,
        option.placement,
        option.fixedReason ?? row.error?.code ?? null,
        row,
      );
  }
  // 並び: (1) 今すぐ取れるもの (2) プライマリ、次にセカンダリの優先順 (3) 提供先の優先の順
  // (4) 台の優先の順 (台なしは同じエージェント・提供先の中で先) (5) id 昇順
  candidates.sort((a, b) => {
    if (a.available !== b.available) return a.available ? -1 : 1;
    if (a.is_primary !== b.is_primary) return a.is_primary ? -1 : 1;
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

/** ホストを渡すときは、台が使えて、エージェント (と提供先の鍵) が台に要るものを台が出すこと */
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
export function projectDefaultRequires(projectId: string, configText: string): string[] {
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

function assertModLease(lease: LeaseRow) {
  if (parseJson<{ runner_request_id?: string }>(lease.external_ref, {}).runner_request_id)
    throw new ApiError("forbidden", "Runner が管理中の lease です");
}

export function leaseRoutes() {
  const app = new Hono<{ Bindings: Env; Variables: HubVariables }>();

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
    const candidates = await computeCandidates(
      c.env.DB,
      requires,
      projectId,
      url.searchParams.get("runner") === "true" ? await readyRunners(c.env, projectId) : undefined,
    );
    const plan = delegation(candidates, {
      runner: url.searchParams.get("runner") === "true",
      parallel: url.searchParams.get("parallel") === "true",
      exclude_pool_id: url.searchParams.get("exclude_pool_id") ?? undefined,
    });
    return c.json({
      candidates,
      wait_for: plan.waitFor,
      recommended_agent_id: plan.targets[0]?.agent_id ?? null,
    });
  });

  // lease の取得 (L-01, L-02, L-03)
  const acquire = async (
    c: Context<{ Bindings: Env; Variables: HubVariables }>,
    dispatch: boolean,
  ) => {
    const body = await c.req.json();
    if (!dispatch && body && typeof body === "object" && "start" in body)
      throw new ApiError("validation_failed", "起動依頼は /v1/starts/dispatch に登録してください");
    const input = dispatch
      ? workerDispatchSchema.parse(body)
      : { ...leaseCreateSchema.parse(body), start: undefined, monitor_owner: undefined };
    if (input.start) checkBrief(input.start.acceptance);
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
    let organizer = false;
    if (input.task_id) {
      const task = await getTask(db, input.task_id);
      organizer = taskOut(task).data.organizer === true;
      const principal = c.get("principal");
      const monitor =
        principal.kind === "connection_key" && principal.role === "hub" && input.monitor_owner;
      if (
        input.start &&
        organizer &&
        ((principal.kind !== "hub_token" && !monitor) || input.project_id !== "quartetto")
      )
        throw new ApiError("forbidden", "整理役の起動は管理者か監視の担当に限ります");
      await assertWorkerAdmission(
        db,
        input.project_id,
        taskOut(task),
        await openSymptoms(db, task.id),
      );
    }
    const requires = input.requires ?? projectDefaultRequires(input.project_id, project.config);

    let agentId: string | null = input.agent_id ?? null;
    const providerId = input.provider_id ?? null;
    const hostId = input.host_id ?? null;
    if (hostId && !agentId && !providerId) {
      throw new ApiError("validation_failed", "host_id は agent_id と一緒に渡す", {
        issues: ["host_id: agent_id が要る"],
      });
    }

    const hosts = input.start ? await readyRunners(c.env, input.project_id) : null;
    if (input.start && !hosts?.hosts.length)
      throw new ApiError("agent_offline", "起動先の Runner が設定されていません");
    const acquireFor = async (candidate: Candidate): Promise<LeaseRow> => {
      if (input.start)
        await assertStartAllowed(db, sharesConductorPool(candidate), input.start.claude_reason);
      const leaseId = generateId("lease");
      const placement = {
        agentId: candidate.agent_id,
        providerId: candidate.provider_id,
        hostId: candidate.host_id,
      };
      const host = runnerHostFor(hosts ?? [], candidate);
      const profile = runnerProfile(candidate.kind);
      if (input.start && organizer && (!profile?.organizerToken || input.start.from_lease_id))
        throw new ApiError("validation_failed", "この担当は記憶の整理に対応していません");
      const reserved =
        input.start && host && profile
          ? {
              requestId: `start_${leaseId}`,
              host,
              monitorOwner: organizer ? input.monitor_owner : undefined,
              input: {
                ...input.start,
                origin: "conductor",
                organizer_delivery: organizer
                  ? profile.organizerToken === "redeem"
                    ? "redeem"
                    : "direct"
                  : undefined,
                project_id: input.project_id,
                kind: candidate.kind,
                provider_id: candidate.provider_id ?? undefined,
              },
            }
          : undefined;
      if (input.start && !reserved)
        throw new ApiError("agent_offline", "指定した担当を起動できる Runner が登録されていません");
      if (input.start?.from_lease_id && (!reserved || !profile?.reuse))
        throw new ApiError("validation_failed", "元の Runner が同じ担当で引き継げる作業に限ります");
      const ok = await tryAcquire(
        db,
        leaseId,
        placement,
        input.project_id,
        input.task_id ?? null,
        reserved,
      );
      if (!ok && input.start?.from_lease_id)
        throw new ApiError("stale_base", "引き継ぎ元か担当の空き状況が変わっています");
      if (!ok && reserved?.monitorOwner)
        throw new ApiError("stale_base", "監視の担当、整理役の設定、または空き状況が変わりました");
      if (!ok) throw await diagnoseFailure(db, placement, input.project_id);
      // L-06: 取得のたびにイベントを記録する
      if (!reserved)
        await addEvent(db, { taskId: input.task_id ?? null, leaseId }, "lease.acquired", {
          agent_id: candidate.agent_id,
          provider_id: candidate.provider_id,
          host_id: candidate.host_id,
          project_id: input.project_id,
        });
      await recomputeTaskState(c.env, input.task_id);
      return getLease(db, leaseId);
    };

    const candidates = await computeCandidates(db, requires, input.project_id, hosts ?? undefined);
    const busy = async (id: string) => {
      if (input.start && input.task_id)
        await rememberWait(db, input.task_id, input.project_id, input.requires);
      return new ApiError(
        "primary_busy",
        "プライマリが使用中です。空きができたら同じタスクで再試行してください",
        { agent_id: id, task_id: input.task_id ?? null },
      );
    };
    let targets: Candidate[];
    if (agentId || providerId) {
      const query = agentId
        ? db.prepare("SELECT * FROM agents WHERE id = ?").bind(agentId)
        : db.prepare(
            `SELECT * FROM agents WHERE ${usesProviderSql("kind")} ORDER BY enabled DESC,sort_order,id LIMIT 1`,
          );
      const agentRow = await query.first<AgentRowFull>();
      if (!agentRow) throw notFound("agent");
      agentId = agentRow.id;
      const agent = toPlacementAgent(agentRow);
      let provider: ProviderRow | null = null;
      if (providerId) {
        provider =
          (await db
            .prepare("SELECT * FROM providers WHERE id = ?")
            .bind(providerId)
            .first<ProviderRow>()) ?? null;
        if (!provider) throw notFound("provider");
        if (!usesApiProvider(agent.kind)) {
          throw new ApiError(
            "validation_failed",
            "このエージェントでは API 提供先を指定できません",
            {
              issues: ["provider_id: 提供先を選択できないエージェント"],
            },
          );
        }
      }
      if (input.start && hostId && !hosts?.hosts.includes(hostId))
        throw new ApiError(
          "agent_offline",
          "指定したホストで Runner を利用できません。接続と作業フォルダを確認してください",
        );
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
    } else {
      const plan = delegation(candidates, { ...input, runner: !!input.start });
      if (plan.waitFor) throw await busy(plan.waitFor);
      targets = plan.targets;
    }

    let waitingFor: string | null = null;
    const failures: Record<string, string> = {};
    for (const candidate of targets) {
      try {
        return c.json(leaseOut(await acquireFor(candidate)), 201);
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        if (err.details?.rule) throw err;
        // 候補を読んだ直後に別の Worker が最後の空きを使った場合も同じ待機方針にする。
        if (!agentId && !input.parallel && candidate.is_primary && isBusy(err.code)) {
          waitingFor = candidate.agent_id;
        } else if (targets.length === 1) throw err;
        const key = candidate.host_id
          ? `${candidate.agent_id}@${candidate.host_id}`
          : candidate.agent_id;
        failures[key] = err.code;
      }
    }
    if (waitingFor) throw await busy(waitingFor);
    throw new ApiError("no_agent_available", "no agent could take the lease", {
      reasons: failures,
    });
  };
  app.post("/leases", (c) => acquire(c, false));
  app.post("/starts/dispatch", (c) => acquire(c, true));

  app.get("/leases", async (c) => {
    const url = new URL(c.req.url);
    const principal = c.get("principal");
    if (principal?.kind === "connection_key" && principal.role === "runner") {
      // メモリ使用量の照合に要る同じホストの作業場所だけを返す。
      const { results } = await c.env.DB.prepare(
        "SELECT id,project_id FROM leases WHERE host_id=? AND status='active'",
      )
        .bind(principal.device)
        .all();
      return c.json({ items: results, next_cursor: null });
    }
    const conditions: string[] = [];
    const binds: unknown[] = [];
    for (const key of [
      "status",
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

  app.get("/leases/:id", async (c) => {
    const db = c.env.DB;
    const lease = await getLease(db, c.req.param("id"));
    const principal = c.get("principal");
    const host =
      principal.kind === "connection_key" && principal.role === "runner"
        ? principal.device
        : principal.kind === "relay_token"
          ? principal.host
          : null;
    if (host && c.req.query("runner_task") === "1" && lease.task_id) {
      // Only the runner currently holding this exact lease sees the task row.
      // Histories, other leases, artifacts and admission data remain in /tasks/:id.
      const task = await db
        .prepare(
          `SELECT t.* FROM tasks t JOIN leases l ON l.task_id=t.id
           JOIN worker_starts s ON s.lease_id=l.id AND s.task_id=t.id
           WHERE l.id=? AND t.id=? AND l.status='active' AND s.host_id=?
           AND s.status IN ('starting','running','held')`,
        )
        .bind(lease.id, lease.task_id, host)
        .first<TaskRow>();
      if (task) return c.json({ ...leaseOut(lease), runner_task: taskOut(task) });
    }
    return c.json(leaseOut(lease));
  });

  // external_ref は浅いマージ。返した lease は 409 (6.8)
  app.patch("/leases/:id", async (c) => {
    const db = c.env.DB;
    const lease = await getLease(db, c.req.param("id"));
    assertModLease(lease);
    if (lease.status === "released") {
      throw new ApiError("lease_released", "lease was already released");
    }
    const input = leasePatchSchema.parse(await c.req.json());
    if (input.external_ref_patch && "runner_request_id" in input.external_ref_patch)
      throw new ApiError("forbidden", "Runner の所有者は変更できません");
    if (input.task_id && input.task_id !== lease.task_id) {
      const task = await getTask(db, input.task_id);
      await assertWorkerAdmission(
        db,
        lease.project_id,
        taskOut(task),
        await openSymptoms(db, task.id),
      );
    }
    const mergedRef = {
      ...parseJson<Record<string, unknown>>(lease.external_ref, {}),
      ...(input.external_ref_patch ?? {}),
    };
    const taskId = input.task_id === undefined ? lease.task_id : input.task_id;
    const changedTask = taskId !== lease.task_id;
    const ts = now();
    const ref = stringifyJson(mergedRef);
    const schedule = changedTask
      ? []
      : await retimeInstructions(db, lease.id, taskId, lease.external_ref, ref, ts);
    const guard = `id=? AND status='active' AND task_id IS ? AND external_ref IS ?${
      changedTask
        ? `
      AND instruction_pending=0 AND instruction_closed=0
      AND (? IS NULL OR EXISTS(SELECT 1 FROM tasks t WHERE t.id=? AND t.project_id=leases.project_id AND t.status NOT IN ('done','cancelled')
      AND NOT EXISTS(SELECT 1 FROM worker_starts s WHERE s.task_id=t.id AND s.status IN ('queued','starting','running','held'))))`
        : ""
    }`;
    const params = [
      lease.id,
      lease.task_id,
      lease.external_ref,
      ...(changedTask ? [taskId, taskId] : []),
    ];
    const update = db
      .prepare(
        `UPDATE leases SET external_ref=?,task_id=?,activity_text=?,last_activity_at=?,updated_at=? WHERE ${guard}`,
      )
      .bind(
        ref,
        taskId,
        input.activity_text !== undefined
          ? activityLine(input.activity_text)
          : changedTask
            ? null
            : (lease.activity_text ?? null),
        input.last_activity_at !== undefined
          ? input.last_activity_at
          : changedTask
            ? null
            : (lease.last_activity_at ?? null),
        ts,
        ...params,
      );
    // タスクの状態は取得と返却の履歴から決まるため、付け替えと両方の履歴に同じ条件をかける。
    const event = (task: string, type: string, payload: Record<string, unknown>) =>
      db
        .prepare(
          `INSERT INTO events(task_id,lease_id,type,payload,created_at)
       SELECT ?,id,?,?,? FROM leases WHERE ${guard}`,
        )
        .bind(task, type, JSON.stringify(payload), ts, ...params);
    const patch = changedTask
      ? (
          await db.batch([
            ...(lease.task_id
              ? [event(lease.task_id, "lease.released", { reason: "stopped" })]
              : []),
            ...(taskId
              ? [
                  event(taskId, "lease.acquired", {
                    agent_id: lease.agent_id,
                    host_id: lease.host_id,
                    provider_id: lease.provider_id,
                    project_id: lease.project_id,
                  }),
                ]
              : []),
            update,
          ])
        ).at(-1)
      : schedule.length
        ? (await db.batch([update, ...schedule]))[0]
        : await update.run();
    if (!patch?.meta.changes)
      throw new ApiError("stale_base", "作業中のタスクか追加指示を確認してください");
    if (changedTask) {
      await recomputeTaskState(c.env, lease.task_id);
      await recomputeTaskState(c.env, taskId);
    }
    const updated = await getLease(db, lease.id);
    if (
      schedule.length ||
      updated.activity_text !== lease.activity_text ||
      updated.last_activity_at !== lease.last_activity_at ||
      changedTask
    )
      await notifyConsoleView(c.env);
    return c.json(leaseOut(updated));
  });

  // lease の返却 (L-04)。すでに返していれば何もせず 200
  app.post("/leases/:id/release", async (c) => {
    const db = c.env.DB;
    const lease = await getLease(db, c.req.param("id"));
    const input = leaseReleaseSchema.parse(await c.req.json().catch(() => ({})));
    if (lease.status === "released") return c.json(leaseOut(lease));
    assertModLease(lease);
    const ts = now();
    const released = await db
      .prepare(
        "UPDATE leases SET status = 'released', released_at = ?, release_reason = ?, updated_at = ? WHERE id = ? AND status='active' AND (instruction_pending=0 OR instruction_closed=1 OR ?=1)",
      )
      .bind(
        ts,
        input.reason ?? null,
        ts,
        lease.id,
        input.reason === "cancelled" || input.cancel_pending ? 1 : 0,
      )
      .run();
    if (!released.meta.changes) {
      const latest = await getLease(db, lease.id);
      if (latest.status === "released") return c.json(leaseOut(latest));
      throw new ApiError("stale_base", "まだ渡していない追加指示があります");
    }
    await addEvent(db, { taskId: lease.task_id, leaseId: lease.id }, "lease.released", {
      reason: input.reason ?? null,
    });
    await recomputeTaskState(c.env, lease.task_id);
    await notifyConsoleView(c.env);
    return c.json(leaseOut(await getLease(db, lease.id)));
  });

  return app;
}
