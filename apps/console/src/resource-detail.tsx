import { agentMissingLabels } from "@quartetto/core/pure/agents-hosts";
import {
  type ConsoleAgentDetail,
  type ConsoleAgentItem,
  type ConsoleHostDetail,
  type ConsoleHostItem,
  type ConsoleLeaseItem,
  type ConsoleResourceEventItem,
  type ConsoleSnapshot,
  isConductorStale,
  leaseReleaseReasonText,
  routeHash,
  shownWorkerState,
} from "@quartetto/core/pure/console";
import { resolveAdapterKind, workerOperations } from "@quartetto/core/pure/worker-profile";
import {
  Activity,
  Check,
  ChevronDown,
  Cloud,
  EyeOff,
  Gauge,
  Inbox,
  Laptop,
  MessageCircle,
  Moon,
  Play,
  Send,
  Server,
  Square,
  Tag,
  X,
} from "lucide-react";
import * as React from "react";
import { AgentAvatar } from "./agent-logo.js";
import { ProjectMark } from "./project-mark.js";
import { SettingsMenu, inPriorityOrder, useSettingsControls } from "./resource-settings.js";
import { isConductorLeaseOf, poolStatusChip } from "./resource-status.js";
import { PoolUsageMeters } from "./usage-meters.js";
import { projectDisplayName, relativeText } from "./view.js";
import { WorkloadRules } from "./workload.js";

/** 実行先詳細の読み込み中の形 (Loading.dc.html) */
export function ResourceSkeleton() {
  return (
    <div className="page-wrap" aria-busy="true" aria-label="読み込み中">
      <div className="page-inner">
        <div className="exec-card" aria-hidden="true">
          <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
            <div className="sk" style={{ width: 44, height: 44, borderRadius: 14 }} />
            <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 8 }}>
              <div className="sk" style={{ width: 140, height: 16 }} />
              <div className="sk" style={{ width: 200, height: 12 }} />
            </div>
            <div className="sk" style={{ width: 70, height: 24, borderRadius: 999 }} />
          </div>
          <div className="sk" style={{ width: "100%", height: 6, borderRadius: 999 }} />
          <div className="sk" style={{ width: "100%", height: 44, borderRadius: 14 }} />
        </div>
        <div className="section-card bordered" aria-hidden="true">
          <div className="sk" style={{ width: 60, height: 12 }} />
          <div className="sk" style={{ width: "70%", height: 14 }} />
          <div className="sk" style={{ width: "55%", height: 14 }} />
          <div className="sk" style={{ width: "66%", height: 14 }} />
        </div>
      </div>
    </div>
  );
}

/**
 * エージェントと台の詳細 (ResourceDetail.dc.html)。
 * 見出し → 枠／ラベル・設定 → 組める相手 (組めない束を含む) → 条件・設定 → 作業中 → 経過。
 */

function agentKindLabel(kind: string): string {
  switch (kind) {
    case "claude":
      return "Claude";
    case "claude-api":
      return "Claude API";
    case "muse":
      return "Muse";
    case "conductor":
      return "Conductor";
    case "antigravity":
      return "Antigravity";
    case "codex":
      return "Codex";
    default:
      return kind;
  }
}

/** 点なしの灰チップ (種類・起こし方) */
function RdPlainChip({ children }: { children: React.ReactNode }) {
  return <span className="chip chip-plain">{children}</span>;
}

function RdSection({
  title,
  right,
  children,
}: { title: string; right?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="rd-card" aria-label={title}>
      <div className="rd-card-head">
        <h2 className="rd-card-title">{title}</h2>
        {right}
      </div>
      {children}
    </section>
  );
}

function RdEmpty({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="rd-empty">
      {icon}
      {children}
    </div>
  );
}

/** 等幅のチップの並び (足りないもの・ラベル・条件) */
function RdMonoChips({ items }: { items: string[] }) {
  return (
    <span className="rd-mono-chips">
      {items.map((item) => (
        <span key={item} className="rd-mono-chip">
          {item}
        </span>
      ))}
    </span>
  );
}

/** キーと値の行 (ラベル・条件・設定) */
function RdKvRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="rd-kv">
      <span className="rd-kv-key">{label}</span>
      <span className="rd-kv-val">{children}</span>
    </div>
  );
}

/** 組めないものの束。開くと相手の名前と足りないものを出す */
function RdUnfitBundle({ label, children }: { label: string; children: React.ReactNode }) {
  const [open, setOpen] = React.useState(false);
  return (
    <div className="rd-bundle">
      <button
        type="button"
        className="rd-bundle-btn"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <EyeOff size={16} />
        <span className="rd-bundle-label">{label}</span>
        <ChevronDown size={16} className={open ? "rd-chev rd-chev-open" : "rd-chev"} />
      </button>
      {open ? <div className="rd-bundle-rows">{children}</div> : null}
    </div>
  );
}

function RdProjectChip({ snapshot, projectId }: { snapshot: ConsoleSnapshot; projectId: string }) {
  const project = (snapshot.projects ?? []).find((p) => p.id === projectId);
  return (
    <span className="rd-pchip">
      <ProjectMark project={project} seed={projectId} />
      {project ? projectDisplayName(project) : projectId}
    </span>
  );
}

function leaseTaskTitle(snapshot: ConsoleSnapshot, lease: ConsoleLeaseItem): string {
  const task = snapshot.tasks.find((t) => t.id === lease.task_id);
  return task?.title ?? lease.activity_text ?? "作業";
}

/** 作業中の状態チップ。手本の文言 (あなた待ち) で出す */
function RdWorkerChip({ lease }: { lease: ConsoleLeaseItem }) {
  const state = lease.latest_worker_status;
  if (state === "needs_input")
    return (
      <span className="chip chip-amber">
        <span className="dot" />
        あなた待ち
      </span>
    );
  if (state === "failed")
    return (
      <span className="chip chip-red">
        <span className="dot" />
        失敗
      </span>
    );
  if (state === "finished")
    return (
      <span className="chip chip-green">
        <span className="dot" />
        完了
      </span>
    );
  if (state === "usage_limited")
    return (
      <span className="chip chip-amber">
        <span className="dot" />
        使用量の上限
      </span>
    );
  return (
    <span className="chip chip-blue">
      <span className="dot" />
      作業中
    </span>
  );
}

/** 作業中の一覧。Conductor は最後、あなた待ちを先に、あとは始めた順 */
function RdWorkList({
  snapshot,
  leases,
  now,
  side,
}: {
  snapshot: ConsoleSnapshot;
  leases: ConsoleLeaseItem[];
  now: Date;
  /** agent は台名、host はエージェントのアバターを出す */
  side: "agent" | "host";
}) {
  const sorted = [...leases].sort((a, b) => {
    const ca = isConductorLeaseOf(snapshot, a) ? 1 : 0;
    const cb = isConductorLeaseOf(snapshot, b) ? 1 : 0;
    if (ca !== cb) return ca - cb;
    const wa = a.latest_worker_status === "needs_input" ? 0 : 1;
    const wb = b.latest_worker_status === "needs_input" ? 0 : 1;
    if (wa !== wb) return wa - wb;
    return a.acquired_at.localeCompare(b.acquired_at);
  });
  return (
    <RdSection title="作業中">
      {sorted.length === 0 ? (
        <RdEmpty icon={<Moon size={16} />}>作業はありません</RdEmpty>
      ) : (
        sorted.map((lease) => {
          const agent = (snapshot.agents ?? []).find((a) => a.id === lease.agent_id);
          const host = (snapshot.hosts ?? []).find((h) => h.id === lease.host_id);
          const title = leaseTaskTitle(snapshot, lease);
          return (
            <div key={lease.id} className="rd-row">
              {side === "host" && agent ? (
                <AgentAvatar
                  kind={agent.kind}
                  name={agent.name}
                  className="res-avatar res-avatar-s"
                  size={13}
                />
              ) : null}
              <span className="rd-row-main">
                {lease.task_id ? (
                  <a
                    className="rd-row-name"
                    href={routeHash({ kind: "task", taskId: lease.task_id })}
                  >
                    {title}
                  </a>
                ) : (
                  <span className="rd-row-name">{title}</span>
                )}
                <RdProjectChip snapshot={snapshot} projectId={lease.project_id} />
                {isConductorLeaseOf(snapshot, lease) ? (
                  <span className="chip chip-gray">Conductor</span>
                ) : null}
                {lease.activity_text ? (
                  <span className="rd-row-activity" data-lease-activity="true">
                    {lease.activity_text}
                  </span>
                ) : null}
              </span>
              {side === "agent" && lease.host_id ? (
                <a
                  className="rd-mono-link"
                  href={routeHash({ kind: "host", hostId: lease.host_id })}
                >
                  {host?.name ?? lease.host_id}
                </a>
              ) : null}
              <RdWorkerChip lease={lease} />
              <span className="rd-row-time">{relativeText(lease.acquired_at, now)}から</span>
            </div>
          );
        })
      )}
    </RdSection>
  );
}

/** 経過の1件の題とアイコン。題はエージェントを主語にする */
function resourceEventLine(
  snapshot: ConsoleSnapshot,
  ev: ConsoleResourceEventItem,
): { title: string; icon: React.ReactNode; tone: string } {
  const agent = (snapshot.agents ?? []).find((a) => a.id === ev.agent_id);
  const name = agent?.name ?? "Worker";
  if (ev.type === "worker.status") {
    const state = shownWorkerState(
      typeof ev.payload.state === "string" ? ev.payload.state : "",
      typeof ev.payload.report_status === "string" ? ev.payload.report_status : null,
    );
    switch (state) {
      case "needs_input":
        return {
          title: `${name} があなた待ちになりました`,
          icon: <MessageCircle size={16} />,
          tone: "amber",
        };
      case "finished":
        return {
          title: `${name} が作業を終えました`,
          icon: <Check size={16} />,
          tone: "green",
        };
      case "failed":
        return { title: `${name} が失敗しました`, icon: <X size={16} />, tone: "red" };
      case "usage_limited":
        return {
          title: `${name} が使用量の上限で止まっています`,
          icon: <Gauge size={16} />,
          tone: "amber",
        };
      default:
        return { title: `${name} が作業中です`, icon: <Activity size={16} />, tone: "blue" };
    }
  }
  if (ev.type === "lease.acquired")
    return {
      title: `${name} が作業を始めました`,
      icon: <Play size={16} />,
      tone: agent?.kind === "muse" ? "violet" : "blue",
    };
  if (ev.type === "lease.released") {
    const reason =
      typeof ev.payload.reason === "string" ? leaseReleaseReasonText(ev.payload.reason) : null;
    return {
      title: reason ? `${name} を閉じました（${reason}）` : `${name} を閉じました`,
      icon: <Square size={16} />,
      tone: "gray",
    };
  }
  if (ev.type === "lease.watch")
    return { title: `${name} に見張りが声をかけました`, icon: <Send size={16} />, tone: "gray" };
  return { title: `${name} の出来事`, icon: <Activity size={16} />, tone: "gray" };
}

/** 経過。同じ lease で続く同じ状態は1件にまとめる */
function RdTimeline({
  snapshot,
  events,
  now,
  side,
}: {
  snapshot: ConsoleSnapshot;
  events: ConsoleResourceEventItem[];
  now: Date;
  side: "agent" | "host";
}) {
  const shown: ConsoleResourceEventItem[] = [];
  const lastStateByLease = new Map<string, string>();
  for (const ev of events) {
    if (ev.type === "worker.status" && ev.lease_id) {
      const state = shownWorkerState(
        typeof ev.payload.state === "string" ? ev.payload.state : "",
        typeof ev.payload.report_status === "string" ? ev.payload.report_status : null,
      );
      if (lastStateByLease.get(ev.lease_id) === state) continue;
      lastStateByLease.set(ev.lease_id, state);
    }
    shown.push(ev);
  }
  return (
    <RdSection title="経過">
      {shown.length === 0 ? (
        <RdEmpty icon={<Inbox size={16} />}>経過はまだありません</RdEmpty>
      ) : (
        <div className="rd-timeline">
          {shown.map((ev, i) => {
            const line = resourceEventLine(snapshot, ev);
            const host = (snapshot.hosts ?? []).find((h) => h.id === ev.host_id);
            const desc = [
              ev.task_title ?? snapshot.tasks.find((t) => t.id === ev.task_id)?.title ?? null,
              side === "agent" && host ? host.name : null,
            ]
              .filter((p) => p !== null)
              .join(" · ");
            return (
              <div key={ev.seq} className="rd-tl-row">
                <span className="rd-tl-rail">
                  <span className={`rd-tl-icon rd-tl-${line.tone}`}>{line.icon}</span>
                  {i < shown.length - 1 ? <span className="rd-tl-line" /> : null}
                </span>
                <span className="rd-tl-body">
                  <span className="rd-tl-head">
                    <span className="rd-tl-title">{line.title}</span>
                    <span className="rd-tl-time">{relativeText(ev.created_at, now)}</span>
                  </span>
                  {desc ? <span className="rd-tl-desc">{desc}</span> : null}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </RdSection>
  );
}

/** 組めない相手の足りないもの。Conductor は中継の台そのものが要る */
function missingFor(agent: ConsoleAgentItem, host: ConsoleHostItem): string[] {
  if (agent.kind === "conductor") {
    const fit = agent.fit_host_ids[0];
    return fit ? [`host:${fit}`] : agentMissingLabels(agent, host);
  }
  return agentMissingLabels(agent, host);
}

export function AgentDetailView({
  detail,
  snapshot,
  now,
}: { detail: ConsoleAgentDetail; snapshot: ConsoleSnapshot; now: Date }) {
  const allAgents = snapshot.agents ?? [];
  const controls = useSettingsControls(
    allAgents.some((a) => a.id === detail.agent.id) ? allAgents : [...allAgents, detail.agent],
    (id) => `/api/agents/${encodeURIComponent(id)}/settings`,
    { reorderUrl: "/api/agents/reorder", excludeFromOrder: (a) => a.kind === "conductor" },
  );
  const agent = (controls.view.find((a) => a.id === detail.agent.id) ??
    detail.agent) as ConsoleAgentItem;
  const hosts = inPriorityOrder(snapshot.hosts ?? []);
  const fitHosts = hosts.filter((h) => agent.fit_host_ids.includes(h.id));
  const unfitHosts = hosts.filter((h) => !agent.fit_host_ids.includes(h.id));
  const pool = (snapshot.pools ?? []).find((p) => p.id === agent.pool_id) ?? null;
  const poolWindows = (pool?.usage?.windows ?? []).filter(
    (w) => w.kind === "five_hour" || w.kind === "seven_day",
  );
  const conductorRunning =
    snapshot.conductor !== null &&
    snapshot.conductor !== undefined &&
    !snapshot.conductor.stopped_by_human_at &&
    !isConductorStale(snapshot.conductor, now);
  const controlHostId =
    agent.kind === "muse"
      ? typeof agent.config?.control_host === "string"
        ? agent.config.control_host
        : null
      : agent.kind === "conductor"
        ? (agent.fit_host_ids[0] ?? null)
        : null;
  const controlHost = hosts.find((h) => h.id === controlHostId) ?? null;
  const operations = workerOperations(
    resolveAdapterKind(agent.kind, agent.kind),
    agent.config ?? {},
  );
  const providerModels =
    agent.kind === "claude-api"
      ? (snapshot.providers ?? [])
          .filter((p) => p.enabled)
          .map((p) => `${p.name}: ${p.model ?? "作業の種類で決まる"}`)
          .join(" / ")
      : "";
  const model =
    providerModels ||
    operations?.model ||
    (operations?.model_source === "config" ? "CLI の既定" : "作業の種類で決まる");
  return (
    <div className="page-wrap">
      <div className="page-inner rd-inner">
        <div className="rd-head">
          <AgentAvatar
            kind={agent.kind}
            name={agent.name}
            className="res-avatar res-avatar-lg"
            size={24}
          />
          <div className="rd-head-main">
            <h2 className="rd-head-name">{agent.name}</h2>
            <div className="rd-head-chips">
              <RdPlainChip>{agentKindLabel(agent.kind)}</RdPlainChip>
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
                    止まっている
                  </span>
                )
              ) : agent.enabled ? (
                <span className="chip chip-green">
                  <span className="dot" />
                  使う
                </span>
              ) : (
                <span className="chip chip-gray">
                  <span className="dot" />
                  使わない
                </span>
              )}
              <span className="chip chip-blue">
                <span className="dot" />
                作業中 {agent.active} /{" "}
                {agent.max_concurrency === null ? "上限なし" : agent.max_concurrency}
              </span>
            </div>
          </div>
          {agent.kind === "conductor" ? null : (
            <SettingsMenu
              name={agent.name}
              enabled={agent.enabled}
              max={agent.max_concurrency}
              controls={controls.controlsFor(agent)}
              hideUnlimitedCount
            />
          )}
        </div>

        {pool ? (
          <section className="rd-card rd-pool" aria-label="枠">
            <div
              className={
                poolWindows.length > 0 ? "res-pool-head" : "res-pool-head rd-pool-head-flat"
              }
            >
              <span className="res-pool-name">{pool.description || pool.id}</span>
              {poolStatusChip(pool, now)}
            </div>
            {poolWindows.length > 0 && pool.usage ? (
              <PoolUsageMeters
                usage={{ ...pool.usage, windows: poolWindows }}
                now={now}
                paused={null}
              />
            ) : null}
          </section>
        ) : null}

        <RdSection title="組める台">
          {fitHosts.length === 0 ? (
            <RdEmpty icon={<Server size={16} />}>組める台はありません</RdEmpty>
          ) : (
            fitHosts.map((host) => {
              const leases = detail.leases.filter((l) => l.host_id === host.id);
              return (
                <div key={host.id} className="rd-fit">
                  <div className="rd-row">
                    <a className="rd-row-name" href={routeHash({ kind: "host", hostId: host.id })}>
                      {host.name}
                    </a>
                    {host.connected === true ? (
                      <span className="chip chip-green">
                        <span className="dot" />
                        接続中
                      </span>
                    ) : host.connected === false ? (
                      <span className="chip chip-red">
                        <span className="dot" />
                        切れている
                      </span>
                    ) : (
                      <span className="chip chip-gray">
                        <span className="dot" />
                        未接続
                      </span>
                    )}
                    <span className="rd-row-count">
                      {host.active} /{" "}
                      {host.max_concurrency === null ? "上限なし" : host.max_concurrency}
                    </span>
                  </div>
                  {leases.map((lease) => (
                    <div key={lease.id} className="rd-subrow">
                      {lease.task_id ? (
                        <a href={routeHash({ kind: "task", taskId: lease.task_id })}>
                          {leaseTaskTitle(snapshot, lease)}
                        </a>
                      ) : (
                        <span>{leaseTaskTitle(snapshot, lease)}</span>
                      )}
                      <RdProjectChip snapshot={snapshot} projectId={lease.project_id} />
                    </div>
                  ))}
                </div>
              );
            })
          )}
          {unfitHosts.length > 0 ? (
            <RdUnfitBundle label={`組めない台 ${unfitHosts.length}`}>
              {unfitHosts.map((host) => (
                <div key={host.id} className="rd-row rd-row-unfit">
                  <a className="rd-row-name" href={routeHash({ kind: "host", hostId: host.id })}>
                    {host.name}
                  </a>
                  <RdMonoChips items={missingFor(agent, host)} />
                </div>
              ))}
            </RdUnfitBundle>
          ) : null}
        </RdSection>

        {agent.needs.length > 0 || agent.abilities.length > 0 ? (
          <RdSection title="条件">
            {agent.needs.length > 0 ? (
              <RdKvRow label="要るもの">
                <RdMonoChips items={agent.needs} />
              </RdKvRow>
            ) : null}
            {agent.abilities.length > 0 ? (
              <RdKvRow label="できること">
                <RdMonoChips items={agent.abilities} />
              </RdKvRow>
            ) : null}
          </RdSection>
        ) : null}

        <RdSection title="設定">
          {agent.kind === "muse" || agent.kind === "conductor" ? (
            <RdKvRow label={agent.kind === "muse" ? "操作する台" : "動いている台"}>
              {controlHost ? (
                <a
                  className="rd-kv-link"
                  href={routeHash({ kind: "host", hostId: controlHost.id })}
                >
                  {controlHost.name}
                </a>
              ) : (
                (controlHostId ?? "—")
              )}
            </RdKvRow>
          ) : (
            <RdKvRow label="モデル">{model}</RdKvRow>
          )}
        </RdSection>

        <RdWorkList snapshot={snapshot} leases={detail.leases} now={now} side="agent" />
        <RdTimeline snapshot={snapshot} events={detail.events} now={now} side="agent" />
      </div>
    </div>
  );
}

export function HostDetailView({
  detail,
  snapshot,
  now,
}: { detail: ConsoleHostDetail; snapshot: ConsoleSnapshot; now: Date }) {
  const allHosts = snapshot.hosts ?? [];
  const controls = useSettingsControls(
    allHosts.some((h) => h.id === detail.host.id) ? allHosts : [...allHosts, detail.host],
    (id) => `/api/hosts/${encodeURIComponent(id)}/settings`,
    { reorderUrl: "/api/hosts/reorder" },
  );
  const host = (controls.view.find((h) => h.id === detail.host.id) ??
    detail.host) as ConsoleHostItem;
  const agents = inPriorityOrder(snapshot.agents ?? []);
  const conductorFirst = (list: ConsoleAgentItem[]) =>
    [...list].sort((a, b) => Number(b.kind === "conductor") - Number(a.kind === "conductor"));
  const fitAgents = conductorFirst(agents.filter((a) => a.fit_host_ids.includes(host.id)));
  const unfitAgents = conductorFirst(agents.filter((a) => !a.fit_host_ids.includes(host.id)));
  const labelGroups: { head: string; labels: string[] }[] = [];
  for (const head of ["os", "tool", "key", "reach"]) {
    const labels = (host.labels ?? []).filter((l) => l.split(":")[0] === head);
    if (labels.length > 0) labelGroups.push({ head, labels });
  }
  for (const label of host.labels ?? []) {
    const head = label.split(":")[0] as string;
    if (["os", "tool", "key", "reach"].includes(head)) continue;
    const group = labelGroups.find((g) => g.head === head);
    if (group) group.labels.push(label);
    else labelGroups.push({ head, labels: [label] });
  }
  return (
    <div className="page-wrap">
      <div className="page-inner rd-inner">
        <div className="rd-head">
          <span className="res-avatar res-av-k res-avatar-lg" aria-hidden="true">
            {host.start === "container" ? <Cloud size={22} /> : <Laptop size={22} />}
          </span>
          <div className="rd-head-main">
            <h2 className="rd-head-name">{host.name}</h2>
            <div className="rd-head-chips">
              <RdPlainChip>{host.start === "container" ? "入れ物" : "中継の ssh"}</RdPlainChip>
              {!host.enabled ? (
                <span className="chip chip-gray">
                  <span className="dot" />
                  使わない
                </span>
              ) : host.connected === true ? (
                <span className="chip chip-green">
                  <span className="dot" />
                  接続中
                </span>
              ) : host.connected === false ? (
                <span className="chip chip-red">
                  <span className="dot" />
                  切れている
                </span>
              ) : null}
              <span className="chip chip-blue">
                <span className="dot" />
                作業中 {detail.leases.length}
                {host.max_concurrency === null ? "" : ` / ${host.max_concurrency}`}
              </span>
            </div>
          </div>
          <SettingsMenu
            name={host.name}
            enabled={host.enabled}
            max={host.max_concurrency}
            controls={controls.controlsFor(host)}
            hideUnlimitedCount
          />
        </div>

        <RdSection
          title="ラベル"
          right={
            labelGroups.length > 0 && host.labels_reported_at ? (
              <span className="rd-card-note">
                報告 {relativeText(host.labels_reported_at, now)}
              </span>
            ) : null
          }
        >
          {labelGroups.length === 0 ? (
            <RdEmpty icon={<Tag size={16} />}>台の報告はまだありません</RdEmpty>
          ) : (
            labelGroups.map((group) => (
              <RdKvRow key={group.head} label={group.head}>
                <RdMonoChips items={group.labels} />
              </RdKvRow>
            ))
          )}
        </RdSection>

        {host.config.platform === "darwin" && (
          <RdSection
            title="メモリの判定基準"
            right={<span className="rd-card-note">Worker 起動時</span>}
          >
            <WorkloadRules />
          </RdSection>
        )}
        <RdSection title="設定">
          <RdKvRow label="同時に動かせる数">
            {host.max_concurrency === null ? "上限なし" : host.max_concurrency}
          </RdKvRow>
          <RdKvRow label="1 台に同じプロジェクトを 1 つ">
            {host.one_lease_per_project ? "はい" : "いいえ"}
          </RdKvRow>
        </RdSection>

        <RdSection title="組めるエージェント">
          {fitAgents.length === 0 ? (
            <RdEmpty icon={<Server size={16} />}>組めるエージェントはありません</RdEmpty>
          ) : (
            fitAgents.map((agent) => {
              const count = detail.leases.filter((l) => l.agent_id === agent.id).length;
              return (
                <div key={agent.id} className="rd-row">
                  <AgentAvatar
                    kind={agent.kind}
                    name={agent.name}
                    className="res-avatar"
                    size={20}
                  />
                  <a className="rd-row-name" href={routeHash({ kind: "agent", agentId: agent.id })}>
                    {agent.name}
                  </a>
                  {count > 0 ? <span className="rd-row-count">作業中 {count}</span> : null}
                </div>
              );
            })
          )}
          {unfitAgents.length > 0 ? (
            <RdUnfitBundle label={`組めないエージェント ${unfitAgents.length}`}>
              {unfitAgents.map((agent) => (
                <div key={agent.id} className="rd-row rd-row-unfit">
                  <AgentAvatar
                    kind={agent.kind}
                    name={agent.name}
                    className="res-avatar"
                    size={20}
                  />
                  <a className="rd-row-name" href={routeHash({ kind: "agent", agentId: agent.id })}>
                    {agent.name}
                  </a>
                  <RdMonoChips items={missingFor(agent, host)} />
                </div>
              ))}
            </RdUnfitBundle>
          ) : null}
        </RdSection>

        <RdWorkList snapshot={snapshot} leases={detail.leases} now={now} side="host" />
        <RdTimeline snapshot={snapshot} events={detail.events} now={now} side="host" />
      </div>
    </div>
  );
}
