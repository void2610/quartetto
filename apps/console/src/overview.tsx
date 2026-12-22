import {
  type ConsoleLeaseItem,
  type ConsoleSnapshot,
  type ConsoleTaskItem,
  activityLine,
  isTaskStalled,
  isWaitingOnHuman,
  leaseOwner,
  routeHash,
  taskHumanAction,
  taskStartNote,
  taskStatusLabel,
  workerStatusLabel,
} from "@quartetto/core/pure/console";
import {
  Activity,
  ArrowUpRight,
  CheckCheck,
  ChevronRight,
  CircleHelp,
  Clock3,
  Cloud,
  Cpu,
  GitPullRequest,
  Layers,
  Monitor,
  RefreshCw,
  Server,
  Settings2,
} from "lucide-react";
import * as React from "react";
import { AgentAvatar } from "./agent-logo.js";
import type { AppProps } from "./app-props.js";
import { agentPools, hostStateOf } from "./resource-status.js";
import type { PanelTab } from "./swipe.js";
import { Question } from "./task-actions.js";
import { statusTone } from "./task-status.js";
import { AgentUsage } from "./usage-meters.js";
import {
  type ConsoleViewModel,
  formatHm,
  panelReviewRows,
  panelRunningLeases,
  projectDisplayName,
  relativeText,
} from "./view.js";
import { WorkerQuestion } from "./worker-question.js";
import "./overview.css";

type Props = {
  app: AppProps;
  vm: ConsoleViewModel;
  onOpenPanel: (tab: PanelTab) => void;
};

function OverviewHeading({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <header className="ov-heading">
      <h2>{title}</h2>
      {children}
    </header>
  );
}

function Metrics({ app: { snapshot }, vm, onOpenPanel }: Props) {
  const hosts = (snapshot.hosts ?? []).filter((h) => h.enabled && h.connected !== null);
  const connected = hosts.filter((h) => h.connected).length;
  const reviews = panelReviewRows(snapshot);
  return (
    <nav className="ov-metrics" aria-label="稼働の概要">
      <button type="button" onClick={() => onOpenPanel("running")}>
        <span>
          <Activity size={16} />
          稼働中
        </span>
        <strong>{vm.counts.running}</strong>
        <ChevronRight size={16} />
      </button>
      <button
        type="button"
        onClick={() => onOpenPanel("waiting")}
        data-alert={vm.counts.waiting > 0}
      >
        <span>
          <CircleHelp size={16} />
          要対応
        </span>
        <strong>{vm.counts.waiting}</strong>
        <ChevronRight size={16} />
      </button>
      <a href="#/resources">
        <span>
          <Monitor size={16} />
          接続中のマシン
        </span>
        <strong>
          {connected}
          {hosts.length > 0 && <small> / {hosts.length}</small>}
        </strong>
        <ChevronRight size={16} />
      </a>
      <button type="button" onClick={() => onOpenPanel("recent")}>
        <span>
          <GitPullRequest size={16} />
          レビュー待ち
        </span>
        <strong>{reviews.length}</strong>
        <ChevronRight size={16} />
      </button>
    </nav>
  );
}

function Machines({ snapshot }: Pick<AppProps, "snapshot">) {
  const hosts = snapshot.hosts ?? [];
  return (
    <section className="ov-card">
      <OverviewHeading title="マシン">
        <a href="#/resources">
          <Settings2 size={14} />
          管理
        </a>
      </OverviewHeading>
      {hosts.length ? (
        hosts.map((host) => {
          const state = hostStateOf(host);
          const Icon =
            host.connected === null ? Cloud : host.labels.includes("os:linux") ? Server : Monitor;
          return (
            <a className="ov-row" key={host.id} href={routeHash({ kind: "host", hostId: host.id })}>
              <span className="ov-device">
                <Icon size={17} />
              </span>
              <span className="ov-copy">
                <b>{host.name}</b>
                <small>
                  稼働中 {host.active}
                  {host.max_concurrency !== null && ` / ${host.max_concurrency}`}
                </small>
              </span>
              <span className="ov-host-state">
                <i style={{ background: state.color }} />
                {state.label}
              </span>
              <ChevronRight size={14} />
            </a>
          );
        })
      ) : (
        <div className="ov-empty">
          <Monitor size={24} />
          <b>マシンは未登録です</b>
          <a href="#/resources">
            Runner の接続を設定する
            <ChevronRight size={14} />
          </a>
        </div>
      )}
    </section>
  );
}

function Agents({ snapshot, now }: Pick<AppProps, "snapshot" | "now">) {
  const agents = snapshot.agents ?? [];
  return (
    <>
      <section className="ov-card">
        <OverviewHeading title="AI リソース">
          <a href="#/resources">
            <Settings2 size={14} />
            管理
          </a>
        </OverviewHeading>
        {agents.map((agent) => (
          <a
            key={agent.id}
            className="ov-row ov-agent"
            href={routeHash({ kind: "agent", agentId: agent.id })}
          >
            <AgentAvatar kind={agent.kind} name={agent.name} className="ov-device" size={18} />
            <span className="ov-copy">
              <b>{agent.name}</b>
              {agent.is_primary && <small>優先して使用</small>}
            </span>
            <span className="ov-host-state">
              {agent.enabled
                ? `稼働中 ${agent.active}${agent.max_concurrency === null ? "" : ` / ${agent.max_concurrency}`}`
                : "無効"}
            </span>
            <ChevronRight size={14} />
            {agentPools(agents, snapshot.providers ?? [], snapshot.pools, agent.id)
              .filter((pool) => pool.usage || pool.usage_failed_at)
              .map((pool) => (
                <AgentUsage key={pool.id} pool={pool} now={now} />
              ))}
          </a>
        ))}
        {!agents.length && (
          <div className="ov-empty">
            <Cpu size={24} />
            <b>AI は未登録です</b>
            <p>Runner に登録した AI がここに表示されます。</p>
          </div>
        )}
      </section>
    </>
  );
}

function TaskRow({
  snapshot,
  task,
  lease,
  now,
}: {
  snapshot: ConsoleSnapshot;
  task?: ConsoleTaskItem;
  lease?: ConsoleLeaseItem;
  now: Date;
}) {
  const projectId = task?.project_id ?? lease?.project_id;
  const project = snapshot.projects.find((p) => p.id === projectId);
  const owner = lease && leaseOwner(snapshot, lease);
  const host = lease && snapshot.hosts?.find((h) => h.id === lease.host_id);
  const needsInput = lease?.latest_worker_status === "needs_input";
  const stalled = !!(task && lease && isTaskStalled(task, [lease], now));
  const status = task?.status ?? "in_progress";
  const start = task && !lease ? taskStartNote(task, snapshot) : null;
  const tone = needsInput
    ? "amber"
    : stalled
      ? "red"
      : start && start.kind !== "failed"
        ? "gray"
        : statusTone(status);
  const label = needsInput
    ? "入力待ち"
    : stalled
      ? "停滞中"
      : lease?.latest_worker_status
        ? workerStatusLabel(lease.latest_worker_status)
        : (start?.label ?? taskStatusLabel(status));
  const action = task && isWaitingOnHuman(task) ? taskHumanAction(task.data) : null;
  const updatedAt =
    lease?.last_activity_at ??
    lease?.latest_worker_status_at ??
    task?.updated_at ??
    lease?.acquired_at;
  const meta = [
    project ? projectDisplayName(project) : projectId,
    owner?.name ?? lease?.agent_id,
    host?.name ?? lease?.host_id,
  ].filter(Boolean);
  const taskId = task?.id ?? lease?.task_id;
  const note = action || (start?.note ?? activityLine(lease?.activity_text));
  return (
    <a className="ov-task" href={taskId ? routeHash({ kind: "task", taskId }) : "#/resources"}>
      <span className={`ov-state chip chip-${tone}`}>{label}</span>
      <span className="ov-copy">
        <b>{task?.title ?? (taskId ? "タスクを開く" : "リソースの予約")}</b>
        <small>{meta.length > 0 ? meta.join(" · ") : "未分類"}</small>
        {note && note !== task?.title && <span className="ov-note">{note}</span>}
      </span>
      {updatedAt && <time dateTime={updatedAt}>{relativeText(updatedAt, now)}</time>}
      <ChevronRight size={15} />
    </a>
  );
}

function Tasks({ app: { snapshot, now }, onOpenPanel }: Props) {
  const [filter, setFilter] = React.useState<"all" | "running" | "waiting">("all");
  const [limit, setLimit] = React.useState(8);
  const tasks = new Map(snapshot.tasks.map((task) => [task.id, task]));
  const active = panelRunningLeases(snapshot);
  const assigned = new Set(active.map((lease) => lease.task_id));
  const rows: { task?: ConsoleTaskItem; lease?: ConsoleLeaseItem }[] = active.map((lease) => ({
    task: lease.task_id ? tasks.get(lease.task_id) : undefined,
    lease,
  }));
  for (const task of snapshot.tasks) {
    if (!assigned.has(task.id) && task.status !== "done" && task.status !== "cancelled")
      rows.push({ task });
  }
  const filtered = rows.filter((row) =>
    filter === "running"
      ? !!row.lease
      : filter === "waiting"
        ? row.task?.status === "waiting" || row.lease?.latest_worker_status === "needs_input"
        : true,
  );
  return (
    <section className="ov-card ov-work">
      <OverviewHeading title="タスク">
        <button type="button" onClick={() => onOpenPanel("recent")}>
          <Clock3 size={14} />
          最近の動き
        </button>
      </OverviewHeading>
      {rows.length > 0 && (
        <fieldset className="ov-filter" aria-label="タスクを絞り込む">
          {(
            [
              ["all", "未完了"],
              ["running", "稼働中"],
              ["waiting", "待機中"],
            ] as const
          ).map(([key, label]) => (
            <button
              type="button"
              key={key}
              aria-pressed={filter === key}
              onClick={() => {
                setFilter(key);
                setLimit(8);
              }}
            >
              {label}
            </button>
          ))}
        </fieldset>
      )}
      {filtered.slice(0, limit).map(({ task, lease }) => (
        <TaskRow
          key={lease?.id ?? task?.id}
          lease={lease}
          task={task}
          snapshot={snapshot}
          now={now}
        />
      ))}
      {filtered.length > limit && (
        <button className="ov-more" type="button" onClick={() => setLimit((v) => v + 12)}>
          さらに表示（残り {filtered.length - limit} 件）
        </button>
      )}
      {!filtered.length && (
        <div className="ov-empty ov-empty-tasks">
          <span>
            <Layers size={24} />
          </span>
          <b>{rows.length ? "該当するタスクはありません" : "進行中の作業はありません"}</b>
          {!rows.length && (
            <p>
              Dot・Duet・Muse から Quartetto の MCP コネクタで依頼すると、ここで進捗を確認できます。
            </p>
          )}
        </div>
      )}
    </section>
  );
}

export function Overview(props: Props) {
  const { app, vm, onOpenPanel } = props;
  return (
    <div className="overview" data-overview>
      <div className="ov-inner">
        <div className="ov-mobile-update">
          <span>{app.refreshedAt && `${formatHm(app.refreshedAt.toISOString())} 更新`}</span>
          {app.onRefresh && (
            <button type="button" onClick={app.onRefresh}>
              <RefreshCw size={14} />
              再読み込み
            </button>
          )}
        </div>
        <Metrics {...props} />
        <div className="ov-layout">
          <div className="ov-column">
            {vm.counts.waiting > 0 && (
              <section className="ov-card ov-attention">
                <OverviewHeading title="あなたの対応が必要です">
                  <button type="button" onClick={() => onOpenPanel("waiting")}>
                    すべて表示
                    <ArrowUpRight size={14} />
                  </button>
                </OverviewHeading>
                {vm.asking.slice(0, 3).map((lease) => (
                  <WorkerQuestion
                    key={lease.id}
                    lease={lease}
                    snapshot={app.snapshot}
                    onSubmit={app.onSubmitInstruction}
                  />
                ))}
                {vm.questions.slice(0, 2).map((item) => (
                  <Question key={item.id} item={item} onAnswer={app.onAnswerQuestion} />
                ))}
                {vm.waitingTasks.slice(0, Math.max(0, 3 - vm.questions.length)).map((task) => (
                  <TaskRow key={task.id} task={task} snapshot={app.snapshot} now={app.now} />
                ))}
              </section>
            )}
            <Tasks {...props} />
            <nav className="ov-shortcuts" aria-label="関連する作業">
              <a href="#/agenda">
                <CheckCheck size={16} />
                確認事項 {app.snapshot.agenda_open_count ?? ""}
                <ChevronRight size={14} />
              </a>
              <a href="#/artifacts">
                <Layers size={16} />
                成果物
                <ChevronRight size={14} />
              </a>
            </nav>
          </div>
          <div className="ov-column">
            <Machines snapshot={app.snapshot} />
            <Agents snapshot={app.snapshot} now={app.now} />
          </div>
        </div>
      </div>
    </div>
  );
}
