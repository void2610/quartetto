import { agentDefinition } from "@quartetto/core/pure/agent-catalog";
import {
  type ConsoleAgentItem,
  type ConsoleHostItem,
  type ConsoleLeaseItem,
  type ConsoleProviderItem,
  type ConsoleSnapshot,
  isConductorStale,
  routeHash,
} from "@quartetto/core/pure/console";
import { ArrowRight, Cloud, Copy, Eye, Inbox, Laptop, Moon } from "lucide-react";
import { AgentAvatar } from "./agent-logo.js";
import { type CtxMenuItem, CtxTarget, copyWithToast } from "./context-menu.js";
import { SettingsMenu, useSettingsControls } from "./resource-settings.js";
import { isConductorLeaseOf, poolStatusChip, workingLeaseCount } from "./resource-status.js";
import { PoolUsageMeters } from "./usage-meters.js";
import { projectDisplayName, relativeText } from "./view.js";

function agentSub(agent: ConsoleAgentItem, hosts: ConsoleHostItem[]): string {
  const def = agentDefinition(agent.kind);
  const send = (
    def?.profile
      ? def.profile.send === "midway"
      : agent.abilities.includes("send:midway")
  )
    ? "実行中も指示可能"
    : "実行中の追加指示は不可";
  if (agent.kind === "conductor")
    return ["タスクの割り当てと進捗管理", agent.abilities.includes("see:image") ? "画像対応" : null]
      .filter((p) => p !== null)
      .join(" · ");
  if (def?.profile?.session === "muse") {
    const control = hosts.find((h) => h.id === agent.config?.control_host);
    const where = control ? `${control.name} のブラウザから操作` : "ブラウザから操作";
    return `${where} · 動画非対応`;
  }

  const cli = typeof agent.config?.cli_path === "string" ? agent.config.cli_path : null;
  const command = def?.command ?? (cli ? (cli.split("/").pop() ?? agent.name) : agent.name);
  return `${command} で起動 · ${send}`;
}

function hostSub(host: ConsoleHostItem, conductorHostId: string | null): string {
  const labels = host.labels ?? [];
  const parts: string[] = [];
  if (labels.includes("os:macos")) parts.push("macOS");
  else if (labels.includes("os:windows"))
    parts.push(labels.includes("os:linux") ? "Windows（WSL）" : "Windows");
  else if (labels.includes("os:linux")) parts.push("Linux");
  for (const [label, name] of [
    ["tool:unity", "Unity"],
    ["tool:xcode", "Xcode"],
    ["tool:unreal", "Unreal"],
  ] as const) {
    if (labels.includes(label)) parts.push(name);
  }
  const desc = typeof host.config?.description === "string" ? host.config.description : null;
  if (desc) parts.push(desc);
  else if (host.id === conductorHostId) parts.push("Conductor");
  if (host.start === "container") parts.push("タスクごとにコンテナを作成");
  return parts.reduce(
    (out, part) => (out === "" ? part : `${out}${out.endsWith("）") ? "· " : " · "}${part}`),
    "",
  );
}

type Pool = ConsoleSnapshot["pools"][number];

function resourceCards(
  agents: ConsoleAgentItem[],
  providers: ConsoleProviderItem[],
  pools: Pool[],
) {
  // API の枠は提供先が持つ。複数の提供先が同じ枠を使っても、見出しとエージェント行は一度だけ表示する。
  const api = agents.find((a) => a.kind === "claude-api");
  const apiIds = new Set(api ? [api.pool_id, ...providers.map((p) => p.pool_id)] : []);
  const primary = pools.find((pool) => apiIds.has(pool.id))?.id;
  const groupId = (id: string) => (primary && apiIds.has(id) ? primary : id);
  const groups = new Map<string, { pools: Pool[]; members: ConsoleAgentItem[] }>();
  for (const pool of pools) {
    const id = groupId(pool.id);
    const group = groups.get(id) ?? { pools: [], members: [] };
    group.pools.push(pool);
    groups.set(id, group);
  }
  const remaining: ConsoleAgentItem[] = [];
  for (const agent of agents) {
    const id = agent === api ? primary : agent.pool_id;
    const members = (id ? groups.get(groupId(id))?.members : undefined) ?? remaining;
    members.push(agent);
  }
  // 枠の並びは、その枠のエージェントの並び順で決める。エージェントの無い枠は後ろ
  const cards = [...groups.values()].map((group) => ({
    ...group,
    order: Math.min(...group.members.map((a) => a.sort_order)),
  }));
  cards.sort(
    (a, b) => a.order - b.order || (a.pools[0]?.id ?? "").localeCompare(b.pools[0]?.id ?? ""),
  );
  if (remaining.length)
    cards.push({ pools: [], members: remaining, order: Number.POSITIVE_INFINITY });
  return cards;
}

function PoolHeader({ pool, now }: { pool: Pool; now: Date }) {
  const paused =
    pool.paused_until !== null && new Date(pool.paused_until) > now ? pool.paused_until : null;
  return (
    <>
      <div className="res-pool-head">
        <span className="res-pool-name">{pool.description || pool.id}</span>
        {poolStatusChip(pool, now)}
      </div>
      {pool.usage && pool.usage.windows.length > 0 ? (
        <PoolUsageMeters usage={pool.usage} paused={paused} now={now} />
      ) : null}
    </>
  );
}

export function ResourcesView({ snapshot, now }: { snapshot: ConsoleSnapshot; now: Date }) {
  const agentControls = useSettingsControls(
    snapshot.agents ?? [],
    (id) => `/api/agents/${encodeURIComponent(id)}/settings`,
    { reorderUrl: "/api/agents/reorder", excludeFromOrder: (a) => a.kind === "conductor" },
  );
  const providerControls = useSettingsControls(
    snapshot.providers ?? [],
    (id) => `/api/providers/${encodeURIComponent(id)}/settings`,
    { reorderUrl: "/api/providers/reorder" },
  );
  const hostControls = useSettingsControls(
    snapshot.hosts ?? [],
    (id) => `/api/hosts/${encodeURIComponent(id)}/settings`,
    { reorderUrl: "/api/hosts/reorder" },
  );
  const agents = agentControls.view;
  const providers = providerControls.view;
  const hosts = hostControls.view;
  const pools = snapshot.pools ?? [];
  const agentById = new Map(agents.map((a) => [a.id, a] as const));
  const hostById = new Map(hosts.map((h) => [h.id, h] as const));
  const isConductorLease = (lease: ConsoleLeaseItem): boolean =>
    isConductorLeaseOf(snapshot, lease);
  const activeLeases = snapshot.leases.filter((l) => l.status === "active");
  const connected = hosts.filter((h) => h.enabled && h.connected === true).length;
  const working = workingLeaseCount(snapshot);
  const conductorAgent = agents.find((a) => a.kind === "conductor");
  const conductorHostId =
    conductorAgent?.fit_host_ids[0] ??
    (typeof conductorAgent?.config?.relay_host === "string"
      ? conductorAgent.config.relay_host
      : null);
  const conductorRunning =
    snapshot.conductor !== null &&
    snapshot.conductor !== undefined &&
    !snapshot.conductor.stopped_by_human_at &&
    !isConductorStale(snapshot.conductor, now);

  const cards = resourceCards(agents, providers, pools);
  const agentRow = (agent: ConsoleAgentItem) => {
    const workingHostIds = new Set(
      activeLeases
        .filter((l) => l.agent_id === agent.id && l.host_id)
        .map((l) => l.host_id as string),
    );
    if (agent.kind === "conductor" && conductorRunning && conductorHostId)
      workingHostIds.add(conductorHostId);
    return (
      <div key={agent.id} className="res-agent-wrap">
        <div className={agent.enabled ? "res-agent" : "res-agent res-dim"} data-agent={agent.id}>
          <AgentAvatar kind={agent.kind} name={agent.name} className="res-avatar" size={20} />
          <div className="res-agent-main">
            <div className="res-name">
              <a href={routeHash({ kind: "agent", agentId: agent.id })}>{agent.name}</a>
            </div>
            <div className="res-sub">{agentSub(agent, hosts)}</div>
            {agent.fit_host_ids.length > 0 ? (
              <div className="res-host-tags">
                {agent.fit_host_ids.map((hostId) => {
                  const host = hostById.get(hostId);
                  const on = workingHostIds.has(hostId);
                  return (
                    <a
                      key={hostId}
                      className={on ? "res-host-tag is-on" : "res-host-tag"}
                      href={routeHash({ kind: "host", hostId })}
                      title={on ? `${host?.name ?? hostId}で作業中` : (host?.name ?? hostId)}
                    >
                      {host?.name ?? hostId}
                    </a>
                  );
                })}
              </div>
            ) : null}
          </div>
          <div className="res-side">
            {agent.kind === "conductor" ? (
              conductorRunning ? (
                <span className="chip chip-green">
                  <span className="dot" />
                  動作中
                </span>
              ) : snapshot.conductor?.stopped_by_human_at ? (
                <span className="chip chip-gray">
                  <span className="dot" />
                  終了中
                </span>
              ) : (
                <span className="chip chip-amber">
                  <span className="dot" />
                  停止中
                </span>
              )
            ) : (
              <>
                {!agent.enabled ? (
                  <span className="chip chip-gray">
                    <span className="dot" />
                    無効
                  </span>
                ) : (
                  <span className="res-count">
                    {agent.active === 0 && agent.max_concurrency === null
                      ? "実行中のタスクはありません"
                      : `${agent.active} / ${agent.max_concurrency === null ? "上限なし" : agent.max_concurrency}`}
                  </span>
                )}
                <SettingsMenu
                  name={agent.name}
                  enabled={agent.enabled}
                  max={agent.max_concurrency}
                  controls={agentControls.controlsFor(agent)}
                />
              </>
            )}
          </div>
        </div>
        {agent.kind === "claude-api" ? providers.map(providerRow) : null}
      </div>
    );
  };

  const providerRow = (provider: ConsoleProviderItem, index: number) => (
    <div
      key={provider.id}
      className={provider.enabled ? "res-prov" : "res-prov res-dim"}
      data-provider={provider.id}
    >
      <span className="res-prio">{index + 1}</span>
      <span className="res-prov-name">{provider.name}</span>
      {provider.enabled ? (
        <span className="chip chip-green">
          <span className="dot" />
          使う
        </span>
      ) : (
        <span className="chip chip-gray">
          <span className="dot" />
          無効
        </span>
      )}
      <span className="res-prov-meta">鍵のあるホスト {provider.key_host_count} 台</span>
      {provider.last_used_at ? (
        <span className="res-prov-meta">
          最後に使った {relativeText(provider.last_used_at, now)}
        </span>
      ) : null}
      <SettingsMenu
        name={provider.name}
        enabled={provider.enabled}
        max={provider.max_concurrency}
        controls={providerControls.controlsFor(provider)}
        hideCount
      />
    </div>
  );

  const hostCard = (host: ConsoleHostItem) => {
    const leases = activeLeases.filter((l) => l.host_id === host.id && !isConductorLease(l));
    const menuItems: CtxMenuItem[] = [
      {
        label: "詳細を開く",
        icon: <Eye size={18} />,
        onSelect: () => {
          window.location.hash = routeHash({ kind: "host", hostId: host.id });
        },
      },
    ];
    menuItems.push({
      label: "名前をコピー",
      icon: <Copy size={18} />,
      onSelect: () => copyWithToast(host.name),
    });
    const activeTask = leases.find((l) => l.task_id);
    if (activeTask?.task_id) {
      menuItems.push({
        label: "作業中のタスクを開く",
        icon: <ArrowRight size={18} />,
        onSelect: () => {
          window.location.hash = routeHash({
            kind: "task",
            taskId: activeTask.task_id as string,
          });
        },
      });
    }
    const max = host.max_concurrency;
    const pct = max !== null && max > 0 ? Math.min(100, Math.round((host.active / max) * 100)) : 0;
    return (
      <CtxTarget key={host.id} label="ホストのメニュー" excerpt={host.name} items={menuItems}>
        <article className={host.enabled ? "res-host" : "res-host res-dim"} data-host={host.id}>
          <div className="res-host-top">
            <span className="res-avatar res-av-k" aria-hidden="true">
              {host.start === "container" ? <Cloud size={20} /> : <Laptop size={20} />}
            </span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="res-name">
                <a href={routeHash({ kind: "host", hostId: host.id })}>{host.name}</a>
              </div>
              <div className="res-sub">{hostSub(host, conductorHostId)}</div>
            </div>
            {!host.enabled ? (
              <span className="chip chip-gray">
                <span className="dot" />
                無効
              </span>
            ) : host.connected === true ? (
              <span className="chip chip-green">
                <span className="dot" />
                接続中
              </span>
            ) : host.connected === false ? (
              <span className="chip chip-red">
                <span className="dot" />
                切断
              </span>
            ) : null}
            <SettingsMenu
              name={host.name}
              enabled={host.enabled}
              max={host.max_concurrency}
              controls={hostControls.controlsFor(host)}
            />
          </div>
          {max !== null ? (
            <div className="res-host-meter">
              <div className="meter-row">
                <span>同時実行数</span>
                <span className="meter-value">
                  {host.active} / {max}
                </span>
              </div>
              <div className="meter" aria-hidden="true">
                <div className="meter-fill" style={{ width: `${pct}%` }} />
              </div>
            </div>
          ) : null}
          {leases.length === 0 ? (
            <div className="res-empty">
              <Moon size={16} />
              実行中のタスクはありません
            </div>
          ) : (
            leases.map((lease) => {
              const task = snapshot.tasks.find((t) => t.id === lease.task_id);
              const project = (snapshot.projects ?? []).find((p) => p.id === lease.project_id);
              const agent = lease.agent_id ? agentById.get(lease.agent_id) : undefined;
              const activity = [
                lease.activity_text,
                lease.last_activity_at
                  ? `最終更新 ${relativeText(lease.last_activity_at, now)}`
                  : null,
              ]
                .filter((p) => p !== null)
                .join(" · ");
              return (
                <a
                  key={lease.id}
                  className="res-work"
                  href={
                    lease.task_id
                      ? routeHash({ kind: "task", taskId: lease.task_id })
                      : "#/resources"
                  }
                >
                  {agent ? (
                    <AgentAvatar
                      kind={agent.kind}
                      name={agent.name}
                      className="res-avatar res-avatar-s"
                      size={13}
                    />
                  ) : (
                    <AgentAvatar
                      kind={
                        (snapshot.executors ?? []).find((e) => e.id === lease.executor_id)?.kind ??
                        ""
                      }
                      name={
                        (snapshot.executors ?? []).find((e) => e.id === lease.executor_id)?.name ??
                        "?"
                      }
                      className="res-avatar res-avatar-s"
                      size={13}
                    />
                  )}
                  <span className="res-work-main">
                    <span className="res-work-title">{task?.title ?? lease.task_id}</span>
                    <span className="res-work-sub">
                      {[
                        agent?.name,
                        project ? projectDisplayName(project) : lease.project_id,
                        `${relativeText(lease.acquired_at, now)}から`,
                      ]
                        .filter((p) => p)
                        .join(" · ")}
                    </span>
                    {activity ? (
                      <span className="res-work-sub" data-lease-activity={lease.id}>
                        {activity}
                      </span>
                    ) : null}
                  </span>
                </a>
              );
            })
          )}
        </article>
      </CtxTarget>
    );
  };

  return (
    <div className="page-wrap">
      <div className="page-inner res-inner">
        <header className="res-head">
          <h1 className="res-title">リソース</h1>
          {connected > 0 ? (
            <span className="chip chip-lg chip-green">
              <span className="dot" />
              {connected} 台が接続中
            </span>
          ) : null}
          {working > 0 ? (
            <span className="chip chip-lg chip-blue">
              <span className="dot" />
              {working} 件が作業中
            </span>
          ) : null}
        </header>
        {agents.length === 0 && hosts.length === 0 && pools.length === 0 ? (
          <div className="empty-state">
            <Inbox size={24} />
            <span>エージェントとホストが未登録です</span>
          </div>
        ) : (
          <>
            {agents.length > 0 || pools.length > 0 ? (
              <>
                <div className="res-label">
                  エージェント <span>{agents.length}</span>
                </div>
                {cards.map(({ pools: headers, members }) => (
                  <section
                    className="res-pool"
                    key={headers[0] ? `pool:${headers[0].id}` : "unassigned-agents"}
                    aria-label={
                      headers.map((pool) => pool.description || pool.id).join("・") ||
                      "エージェント"
                    }
                  >
                    {headers.map((pool) => (
                      <PoolHeader key={pool.id} pool={pool} now={now} />
                    ))}
                    {members.map(agentRow)}
                  </section>
                ))}
              </>
            ) : null}
            {hosts.length > 0 ? (
              <>
                <div className="res-label">
                  ホスト <span>{hosts.length}</span>
                </div>
                <div className="res-host-grid">{hosts.map(hostCard)}</div>
              </>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
