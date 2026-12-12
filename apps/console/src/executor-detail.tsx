import {
  type ConsoleExecutorDetail,
  type ConsoleExecutorItem,
  type ConsoleLeaseItem,
  type ConsoleSnapshot,
  filterConsoleEvents,
  routeHash,
} from "@quartetto/core/pure/console";
import { ChevronRight, Inbox, LoaderCircle, Moon } from "lucide-react";
import { executorMenuItems } from "./action-menus.js";
import { AgentAvatar } from "./agent-logo.js";
import { CtxTarget } from "./context-menu.js";
import { LeaseActivity } from "./lease-activity.js";
import { connectionChip, kindLabel } from "./resource-status.js";
import { TimelineList } from "./timeline.js";
import { projectDisplayName, relativeText } from "./view.js";

/** 実行先のカード (ExecutorDetailView で使う) */
function ExecutorCard({
  snapshot,
  executor,
  leases,
  now,
}: {
  snapshot: ConsoleSnapshot;
  executor: ConsoleExecutorItem;
  leases: ConsoleLeaseItem[];
  now: Date;
}) {
  const desc =
    typeof executor.config?.description === "string" ? executor.config.description : null;
  const sub = [
    desc ?? (executor.ssh_host ? `${executor.ssh_host} から操作` : null),
    kindLabel(executor.kind),
  ]
    .filter((p) => p !== null)
    .join(" · ");
  const used = executor.active;
  const max = executor.max_concurrency;
  const pct = max !== null && max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;
  return (
    <CtxTarget
      label="実行先のメニュー"
      excerpt={executor.name}
      items={executorMenuItems(snapshot, executor)}
    >
      <article className={executor.enabled ? "exec-card" : "exec-card exec-dim"}>
        <div className="exec-top">
          <AgentAvatar
            kind={executor.kind}
            name={executor.name}
            className="exec-avatar"
            size={22}
          />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="exec-name">{executor.name}</div>
            <div className="exec-sub">{sub}</div>
          </div>
          {connectionChip(executor)}
        </div>
        <div className="exec-meter" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div className="meter-row">
            <span>同時に動かせる数</span>
            <span className="meter-value">
              {used} / {max === null ? "上限なし" : max}
            </span>
          </div>
          <div className="meter" aria-hidden="true">
            <div className="meter-fill" style={{ width: `${pct}%` }} />
          </div>
        </div>
        {leases.length === 0 ? (
          <div className="exec-empty exec-empty-dimmable">
            <Moon size={16} />
            作業はありません
          </div>
        ) : (
          leases.map((lease) => {
            const task = snapshot.tasks.find((t) => t.id === lease.task_id);
            const project = (snapshot.projects ?? []).find((p) => p.id === lease.project_id);
            return (
              <a
                key={lease.id}
                className="exec-task"
                href={
                  lease.task_id ? routeHash({ kind: "task", taskId: lease.task_id }) : "#/resources"
                }
              >
                <span className="exec-task-icon">
                  <LoaderCircle size={14} className="spin" />
                </span>
                <span className="exec-task-main">
                  <span className="exec-task-title">{task?.title ?? lease.task_id}</span>
                  <span className="exec-task-sub">
                    {project ? projectDisplayName(project) : (lease.project_id ?? "")} ·{" "}
                    {relativeText(lease.acquired_at, now)}
                    から
                  </span>
                  <LeaseActivity lease={lease} now={now} />
                </span>
                <ChevronRight size={16} style={{ color: "var(--muted)" }} />
              </a>
            );
          })
        )}
      </article>
    </CtxTarget>
  );
}

/** 実行先の詳細。同じカードの下に lease.* と worker.status の経過 (手本) */
export function ExecutorDetailView({
  detail,
  snapshot,
  now,
}: { detail: ConsoleExecutorDetail; snapshot: ConsoleSnapshot; now: Date }) {
  // 経過は新しい順 (Hub が seq DESC で返す並びをそのまま使う)
  const events = filterConsoleEvents(detail.events).filter(
    (ev) => ev.type.startsWith("lease.") || ev.type === "worker.status",
  );
  return (
    <div className="page-wrap">
      <div className="page-inner">
        <ExecutorCard
          snapshot={snapshot}
          executor={detail.executor}
          leases={detail.leases.filter((l) => l.status === "active")}
          now={now}
        />
        <section className="section-card bordered" aria-label="経過">
          <h2 className="section-title">経過</h2>
          {events.length === 0 ? (
            <div className="empty-state">
              <Inbox size={24} />
              <span>経過はまだありません</span>
            </div>
          ) : (
            <TimelineList events={events} leases={detail.leases} snapshot={snapshot} />
          )}
        </section>
      </div>
    </div>
  );
}
