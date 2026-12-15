import { agentDefinition } from "@quartetto/core/pure/agent-catalog";
import { agentMissingLabels } from "@quartetto/core/pure/agents-hosts";
import {
  type ConsoleAgentItem,
  type ConsoleHostItem,
  type ConsoleLeaseItem,
  type ConsoleResourceEventItem,
  type ConsoleSnapshot,
  leaseReleaseReasonText,
  routeHash,
  shownWorkerState,
} from "@quartetto/core/pure/console";
import {
  Activity,
  Check,
  ChevronDown,
  EyeOff,
  Gauge,
  Inbox,
  MessageCircle,
  Moon,
  Play,
  Send,
  Square,
  X,
} from "lucide-react";
import * as React from "react";
import { AgentAvatar } from "./agent-logo.js";
import { leaseChip } from "./lease-activity.js";
import { ProjectMark } from "./project-mark.js";
import { isConductorLeaseOf } from "./resource-status.js";
import { projectDisplayName, relativeText } from "./view.js";

/**
 * エージェントとホストの詳細 (ResourceDetail.dc.html)。
 * 見出し → 枠／ラベル・設定 → 組める相手 (組めない束を含む) → 条件・設定 → 作業中 → 経過。
 */

/** 点なしの灰チップ (種類・起こし方) */
export function RdPlainChip({ children }: { children: React.ReactNode }) {
  return <span className="chip chip-plain">{children}</span>;
}

export function RdSection({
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

export function RdEmpty({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="rd-empty">
      {icon}
      {children}
    </div>
  );
}

/** 等幅のチップの並び (足りないもの・ラベル・条件) */
export function RdMonoChips({ items }: { items: string[] }) {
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
export function RdKvRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="rd-kv">
      <span className="rd-kv-key">{label}</span>
      <span className="rd-kv-val">{children}</span>
    </div>
  );
}

export function ResourceDisclosure({
  label,
  icon,
  children,
}: {
  label: string;
  icon: React.ReactNode;
  children: React.ReactNode | ((open: boolean) => React.ReactNode);
}) {
  const [open, setOpen] = React.useState(false);
  const id = React.useId();
  return (
    <>
      <button
        type="button"
        className="rd-bundle-btn"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((value) => !value)}
      >
        {icon}
        <span className="rd-bundle-label">{label}</span>
        <ChevronDown size={16} className={open ? "rd-chev rd-chev-open" : "rd-chev"} />
      </button>
      <div id={id} className="rd-reveal" inert={!open}>
        <div className="rd-bundle-rows">
          {typeof children === "function" ? children(open) : children}
        </div>
      </div>
    </>
  );
}

/** 組めないものの束。開くと相手の名前と足りないものを出す */
export function RdUnfitBundle({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="rd-bundle">
      <ResourceDisclosure label={label} icon={<EyeOff size={16} />}>
        {children}
      </ResourceDisclosure>
    </div>
  );
}

export function RdProjectChip({
  snapshot,
  projectId,
}: { snapshot: ConsoleSnapshot; projectId: string }) {
  const project = (snapshot.projects ?? []).find((p) => p.id === projectId);
  return (
    <span className="rd-pchip">
      <ProjectMark project={project} seed={projectId} />
      {project ? projectDisplayName(project) : projectId}
    </span>
  );
}

export function leaseTaskTitle(snapshot: ConsoleSnapshot, lease: ConsoleLeaseItem): string {
  const task = snapshot.tasks.find((t) => t.id === lease.task_id);
  return task?.title ?? lease.activity_text ?? "作業";
}

/** 作業中の状態チップ。手本の文言 (要対応) で出す */
function RdWorkerChip({ lease }: { lease: ConsoleLeaseItem }) {
  const chip = leaseChip(lease);
  return (
    <span className={`chip ${chip.tone}`}>
      <span className="dot" />
      {lease.latest_worker_status === "needs_input" ? "要対応" : chip.label}
    </span>
  );
}

/** 作業中の一覧。Conductor は最後、要対応を先に、あとは始めた順 */
export function RdWorkList({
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
        <RdEmpty icon={<Moon size={16} />}>実行中のタスクはありません</RdEmpty>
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
                  <span className="rd-row-activity" data-lease-activity={lease.id}>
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
          title: `${name} が対応を求めています`,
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
      case "held":
        return { title: `${name} の作業を保留しています`, icon: <Moon size={16} />, tone: "amber" };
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
      tone: agentDefinition(agent?.kind ?? "")?.logo === "muse" ? "violet" : "blue",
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
    return { title: `${name} に進捗の報告を依頼しました`, icon: <Send size={16} />, tone: "gray" };
  return { title: `${name} のイベント`, icon: <Activity size={16} />, tone: "gray" };
}

/** 経過。同じ lease で続く同じ状態は1件にまとめる */
export function RdTimeline({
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
    <RdSection title="実行履歴">
      {shown.length === 0 ? (
        <RdEmpty icon={<Inbox size={16} />}>履歴はありません</RdEmpty>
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
export function missingFor(agent: ConsoleAgentItem, host: ConsoleHostItem): string[] {
  if (agent.kind === "conductor") {
    const fit = agent.fit_host_ids[0];
    return fit ? [`host:${fit}`] : agentMissingLabels(agent, host);
  }
  return agentMissingLabels(agent, host);
}
