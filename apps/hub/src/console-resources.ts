import { relayHostOf } from "@quartetto/core";
import { agentFitHostIds, providerKeyLabel } from "@quartetto/core/pure/agents-hosts";
import type {
  ConsoleAgentDetail,
  ConsoleAgentItem,
  ConsoleEventItem,
  ConsoleExecutorDetail,
  ConsoleExecutorItem,
  ConsoleHostDetail,
  ConsoleHostItem,
  ConsolePoolItem,
  ConsoleProjectItem,
  ConsoleProviderItem,
  ConsoleResourceEventItem,
} from "@quartetto/core/pure/console";
import { GUARD_EVENT, GUARD_HISTORY_LIMIT, isGuardId } from "@quartetto/core/pure/guard-rules";
import type { PoolUsage } from "@quartetto/core/pure/usage";
import { type EventRow, eventOut } from "./console-events.js";
import type { taskQueries } from "./console-tasks.js";
import { parseJson } from "./db/helpers.js";
import { notFound } from "./errors.js";
import { readRelayAgentConnected } from "./relay-status.js";

/** D1 は1つの文に100個までしか値を結べないため、IN (...) はこの件数ずつに分ける */
const IN_CHUNK = 90;

export function resourceQueries(
  db: D1Database,
  leasesFor: ReturnType<typeof taskQueries>["leasesFor"],
) {
  const projects = async (): Promise<ConsoleProjectItem[]> => {
    // FIX-66: 並びは sort_order の順 (同点は id 順)。移行前の行は NULL なので末尾に寄せる
    const { results } = await db
      .prepare(
        "SELECT * FROM projects WHERE status = 'active' ORDER BY sort_order IS NULL, sort_order, id",
      )
      .all<{
        id: string;
        name: string;
        repo: string | null;
        config: string;
        status: string;
        created_at: string;
        updated_at: string;
        emoji: string | null;
        display_name: string | null;
        sort_order: number | null;
        hidden_at: string | null;
      }>();
    return results.map((r) => ({
      ...r,
      config: parseJson(r.config, {}),
      sort_order: r.sort_order ?? 0,
      hidden_at: r.hidden_at ?? null,
    }));
  };

  const pools = async (): Promise<ConsolePoolItem[]> => {
    // FIX-60: 使用数は pool ごとに数えず、GROUP BY の1回でまとめて数える
    const [{ results }, { results: counts }] = await Promise.all([
      db.prepare("SELECT * FROM pools ORDER BY id").all<{
        id: string;
        capacity: number | null;
        paused_until: string | null;
        description: string;
        usage: string | null;
        created_at: string;
        updated_at: string;
      }>(),
      db
        .prepare(
          `SELECT pool_id, COUNT(*) AS n FROM (
             SELECT l.id AS lease_id, a.pool_id AS pool_id FROM leases l JOIN agents a ON a.id = l.agent_id
             WHERE l.status = 'active' AND a.pool_id IS NOT NULL
             UNION
             SELECT l.id AS lease_id, pr.pool_id AS pool_id FROM leases l JOIN providers pr ON pr.id = l.provider_id
             WHERE l.status = 'active' AND pr.pool_id IS NOT NULL
           ) GROUP BY pool_id`,
        )
        .all<{ pool_id: string; n: number }>(),
    ]);
    const activeByPool = new Map(counts.map((c) => [c.pool_id, c.n]));
    return results.map((r) => ({
      ...r,
      usage: r.usage ? (parseJson(r.usage, null) as PoolUsage | null) : null,
      active: activeByPool.get(r.id) ?? 0,
    }));
  };

  type ExecutorRow = {
    id: string;
    kind: string;
    name: string;
    pool_id: string | null;
    capabilities: string;
    max_concurrency: number | null;
    config: string;
    enabled: number;
    sort_order: number;
    created_at: string;
    updated_at: string;
    agent_id?: string | null;
    host_id?: string | null;
  };

  const executorOut = async (r: ExecutorRow, active?: number): Promise<ConsoleExecutorItem> => {
    const config = parseJson<Record<string, unknown>>(r.config, {});
    const sshHost = typeof config.ssh_host === "string" ? config.ssh_host : null;
    const relayHost = relayHostOf(config);
    let activeCount = active;
    if (activeCount === undefined) {
      const row = await db
        .prepare("SELECT COUNT(*) AS n FROM leases WHERE executor_id = ? AND status = 'active'")
        .bind(r.id)
        .first<{ n: number }>();
      activeCount = row?.n ?? 0;
    }
    return {
      id: r.id,
      kind: r.kind,
      name: r.name,
      pool_id: r.pool_id,
      capabilities: parseJson<string[]>(r.capabilities, []),
      max_concurrency: r.max_concurrency,
      config,
      enabled: r.enabled === 1,
      sort_order: r.sort_order,
      active: activeCount,
      created_at: r.created_at,
      updated_at: r.updated_at,
      ssh_host: sshHost,
      // つながりは D1 の relay_agent_status を読む (RelayHub は呼ばない)
      agent_connected: relayHost
        ? await readRelayAgentConnected(db, relayHost).catch(() => false)
        : null,
      agent_id: r.agent_id ?? null,
      host_id: r.host_id ?? null,
    };
  };

  const executors = async (): Promise<ConsoleExecutorItem[]> => {
    // FIX-60: 使用数は GROUP BY の1回。つながりの確認は実行先ごとに並べて聞く
    const [{ results }, { results: counts }] = await Promise.all([
      db.prepare("SELECT * FROM executors ORDER BY sort_order, id").all<ExecutorRow>(),
      db
        .prepare(
          "SELECT executor_id, COUNT(*) AS n FROM leases WHERE status = 'active' GROUP BY executor_id",
        )
        .all<{ executor_id: string; n: number }>(),
    ]);
    const activeByExecutor = new Map(counts.map((c) => [c.executor_id, c.n]));
    return Promise.all(results.map((r) => executorOut(r, activeByExecutor.get(r.id) ?? 0)));
  };

  type AgentRow = {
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
    created_at: string;
    updated_at: string;
  };
  type HostRow = {
    id: string;
    name: string;
    start: string;
    labels: string;
    labels_reported_at: string | null;
    max_concurrency: number | null;
    one_lease_per_project: number;
    config: string;
    enabled: number;
    sort_order: number;
    created_at: string;
    updated_at: string;
  };

  const hostRows = async (): Promise<HostRow[]> => {
    const { results } = await db
      .prepare("SELECT * FROM hosts ORDER BY sort_order, id")
      .all<HostRow>();
    return results;
  };

  const hostItem = async (r: HostRow, active: number): Promise<ConsoleHostItem> => {
    const config = parseJson<Record<string, unknown>>(r.config, {});
    // つながりは D1 の relay_agent_status を読む。入れ物を作る台は中継が無いので null
    const relayHost = r.start === "relay" ? (relayHostOf(config) ?? r.id) : null;
    return {
      id: r.id,
      name: r.name,
      start: r.start,
      labels: parseJson<string[]>(r.labels, []),
      labels_reported_at: r.labels_reported_at,
      max_concurrency: r.max_concurrency,
      one_lease_per_project: r.one_lease_per_project === 1,
      config,
      enabled: r.enabled === 1,
      sort_order: r.sort_order,
      active,
      connected: relayHost ? await readRelayAgentConnected(db, relayHost).catch(() => false) : null,
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  };

  const hosts = async (): Promise<ConsoleHostItem[]> => {
    // 台の active は Conductor の lease を数えない (台で新しく何も起こさず、空きにも数えない)
    const [rows, { results: counts }] = await Promise.all([
      hostRows(),
      db
        .prepare(
          `SELECT l.host_id AS id, COUNT(*) AS n FROM leases l
           WHERE l.status = 'active' AND l.host_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM agents ca WHERE ca.id = l.agent_id AND ca.kind = 'conductor')
           GROUP BY l.host_id`,
        )
        .all<{ id: string; n: number }>(),
    ]);
    const activeByHost = new Map(counts.map((c) => [c.id, c.n]));
    return Promise.all(rows.map((r) => hostItem(r, activeByHost.get(r.id) ?? 0)));
  };

  const fitHostList = (rows: HostRow[]) =>
    rows.map((h) => ({
      id: h.id,
      labels: parseJson<string[]>(h.labels, []),
      config: parseJson<Record<string, unknown>>(h.config, {}),
    }));

  const agentItem = (
    r: AgentRow,
    active: number,
    fitHosts: ReturnType<typeof fitHostList>,
  ): ConsoleAgentItem => {
    const config = parseJson<Record<string, unknown>>(r.config, {});
    const needs = parseJson<string[]>(r.needs, []);
    return {
      id: r.id,
      kind: r.kind,
      name: r.name,
      pool_id: r.pool_id,
      needs,
      abilities: parseJson<string[]>(r.abilities, []),
      max_concurrency: r.max_concurrency,
      config,
      enabled: r.enabled === 1,
      sort_order: r.sort_order,
      active,
      fit_host_ids: agentFitHostIds({ kind: r.kind, needs, config }, fitHosts),
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  };

  const agents = async (): Promise<ConsoleAgentItem[]> => {
    const [{ results }, { results: counts }, hostList] = await Promise.all([
      db.prepare("SELECT * FROM agents ORDER BY sort_order, id").all<AgentRow>(),
      db
        .prepare(
          "SELECT agent_id AS id, COUNT(*) AS n FROM leases WHERE status = 'active' AND agent_id IS NOT NULL GROUP BY agent_id",
        )
        .all<{ id: string; n: number }>(),
      hostRows(),
    ]);
    const activeByAgent = new Map(counts.map((c) => [c.id, c.n]));
    const fitHosts = fitHostList(hostList);
    return results.map((r) => agentItem(r, activeByAgent.get(r.id) ?? 0, fitHosts));
  };

  const providers = async (): Promise<ConsoleProviderItem[]> => {
    const [{ results }, { results: usage }, hostList] = await Promise.all([
      db.prepare("SELECT * FROM providers ORDER BY sort_order, id").all<{
        id: string;
        name: string;
        pool_id: string | null;
        api_key_file: string;
        enabled: number;
        sort_order: number;
        max_concurrency: number | null;
        created_at: string;
        updated_at: string;
      }>(),
      db
        .prepare(
          `SELECT provider_id AS id,
                  SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS n,
                  MAX(acquired_at) AS at
           FROM leases WHERE provider_id IS NOT NULL GROUP BY provider_id`,
        )
        .all<{ id: string; n: number; at: string | null }>(),
      hostRows(),
    ]);
    const activeByProvider = new Map(usage.map((c) => [c.id, c.n]));
    const lastByProvider = new Map(usage.map((c) => [c.id, c.at]));
    const hostLabels = hostList.map((h) => parseJson<string[]>(h.labels, []));
    return results.map((r) => ({
      id: r.id,
      name: r.name,
      pool_id: r.pool_id,
      enabled: r.enabled === 1,
      sort_order: r.sort_order,
      max_concurrency: r.max_concurrency,
      active: activeByProvider.get(r.id) ?? 0,
      key_host_count: hostLabels.filter((labels) =>
        labels.includes(providerKeyLabel(r.api_key_file)),
      ).length,
      last_used_at: lastByProvider.get(r.id) ?? null,
      created_at: r.created_at,
      updated_at: r.updated_at,
    }));
  };

  // 詳細の経過: そのエージェント／台の lease (閉じたものを含む) の lease.* と worker.status を新しい順に50件。
  // lease は leases_agent_active / leases_host_active (status が先頭) で、出来事は events_lease で引く
  const resourceEvents = async (
    column: "agent_id" | "host_id",
    id: string,
  ): Promise<ConsoleResourceEventItem[]> => {
    const { results: leaseRows } = await db
      .prepare(`SELECT id FROM leases WHERE status IN ('active', 'released') AND ${column} = ?`)
      .bind(id)
      .all<{ id: string }>();
    if (leaseRows.length === 0) return [];
    type ResourceEventRow = EventRow & {
      task_title: string | null;
      agent_id: string | null;
      host_id: string | null;
      executor_id: string | null;
    };
    const allEventRows: ResourceEventRow[] = [];
    const leaseIds = leaseRows.map((l) => l.id);
    for (let i = 0; i < leaseIds.length; i += IN_CHUNK) {
      const chunk = leaseIds.slice(i, i + IN_CHUNK);
      const marks = chunk.map(() => "?").join(",");
      const { results: eventRows } = await db
        .prepare(
          // 索引を任せると events_lease_type を選び、読む行が増える (executor の詳細と同じ)
          `SELECT e.*, t.title AS task_title, l.agent_id AS agent_id, l.host_id AS host_id,
                  l.executor_id AS executor_id
           FROM events AS e INDEXED BY events_lease
           JOIN leases l ON l.id = e.lease_id
           LEFT JOIN tasks t ON t.id = COALESCE(e.task_id, l.task_id)
           WHERE e.lease_id IN (${marks}) AND (e.type LIKE 'lease.%' OR e.type = 'worker.status')
           ORDER BY e.seq DESC LIMIT 50`,
        )
        .bind(...chunk)
        .all<ResourceEventRow>();
      allEventRows.push(...eventRows);
    }
    allEventRows.sort((a, b) => b.seq - a.seq);
    return allEventRows.slice(0, 50).map((r) => ({
      seq: r.seq,
      task_id: r.task_id,
      lease_id: r.lease_id,
      type: r.type,
      payload: parseJson(r.payload, {}),
      created_at: r.created_at,
      task_title: r.task_title ?? null,
      agent_id: r.agent_id ?? null,
      host_id: r.host_id ?? null,
      executor_id: r.executor_id ?? null,
    }));
  };

  const guardHistory = async () => {
    const { results } = await db
      .prepare(
        "SELECT payload, created_at FROM events WHERE type = ? ORDER BY created_at DESC, seq DESC LIMIT ?",
      )
      .bind(GUARD_EVENT, GUARD_HISTORY_LIMIT)
      .all<{ payload: string; created_at: string }>();
    return results.flatMap(({ payload, created_at }) => {
      const rule = parseJson<{ rule?: unknown } | null>(payload, null)?.rule;
      return isGuardId(rule) ? [{ rule, created_at }] : [];
    });
  };

  const agent = async (id: string): Promise<ConsoleAgentDetail> => {
    const row = await db.prepare("SELECT * FROM agents WHERE id = ?").bind(id).first<AgentRow>();
    if (!row) throw notFound("agent");
    const [activeLeases, hostList, detailEvents, history] = await Promise.all([
      leasesFor("status = 'active' AND agent_id = ?", id),
      hostRows(),
      resourceEvents("agent_id", id),
      row.kind === "conductor" ? guardHistory() : undefined,
    ]);
    return {
      ...(history ? { guard_history: history } : {}),
      agent: agentItem(row, activeLeases.length, fitHostList(hostList)),
      leases: activeLeases,
      events: detailEvents,
    };
  };

  const host = async (id: string): Promise<ConsoleHostDetail> => {
    const row = await db.prepare("SELECT * FROM hosts WHERE id = ?").bind(id).first<HostRow>();
    if (!row) throw notFound("host");
    const [activeLeases, { results: conductorRows }, detailEvents] = await Promise.all([
      leasesFor("status = 'active' AND host_id = ?", id),
      db.prepare("SELECT id FROM agents WHERE kind = 'conductor'").all<{ id: string }>(),
      resourceEvents("host_id", id),
    ]);
    // 台の active は一覧と同じく Conductor の lease を数えない (作業中の一覧には出す)
    const conductorIds = new Set(conductorRows.map((r) => r.id));
    const active = activeLeases.filter((l) => !(l.agent_id && conductorIds.has(l.agent_id))).length;
    return { host: await hostItem(row, active), leases: activeLeases, events: detailEvents };
  };

  const executor = async (id: string): Promise<ConsoleExecutorDetail> => {
    const row = await db
      .prepare("SELECT * FROM executors WHERE id = ?")
      .bind(id)
      .first<ExecutorRow>();
    if (!row) throw notFound("executor");
    // FIX-60: 実行中の lease と全 lease の id は並べて引く
    const [activeLeases, { results: allLeaseRows }] = await Promise.all([
      leasesFor("executor_id = ? AND status = 'active'", id),
      db.prepare("SELECT id FROM leases WHERE executor_id = ?").bind(id).all<{ id: string }>(),
    ]);
    let detailEvents: ConsoleEventItem[] = [];
    if (allLeaseRows.length > 0) {
      // D1 の上限 (1文100個) に当たらないよう90件ずつ引き、seq の新しい順に30件へ絞る
      const allEventRows: EventRow[] = [];
      const leaseIds = allLeaseRows.map((l) => l.id);
      for (let i = 0; i < leaseIds.length; i += IN_CHUNK) {
        const chunk = leaseIds.slice(i, i + IN_CHUNK);
        const marks = chunk.map(() => "?").join(",");
        const { results: eventRows } = await db
          .prepare(
            // 索引を任せると events_lease_type を選び、手元の計測で読む行が events_lease の倍を超える
            `SELECT * FROM events INDEXED BY events_lease WHERE lease_id IN (${marks}) AND (type LIKE 'lease.%' OR type = 'worker.status') ORDER BY seq DESC LIMIT 30`,
          )
          .bind(...chunk)
          .all<EventRow>();
        allEventRows.push(...eventRows);
      }
      allEventRows.sort((a, b) => b.seq - a.seq);
      detailEvents = allEventRows.slice(0, 30).map(eventOut);
    }
    return { executor: await executorOut(row), leases: activeLeases, events: detailEvents };
  };

  return { projects, pools, executors, hosts, agents, providers, agent, host, executor };
}
