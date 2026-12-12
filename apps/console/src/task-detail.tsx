import { agentDefinition } from "@quartetto/core/pure/agent-catalog";
import {
  type ConsoleSnapshot,
  type ConsoleTaskDetail,
  filterConsoleEvents,
  routeHash,
  taskNowLine,
  taskSummary,
  withCurrentStatusRow,
} from "@quartetto/core/pure/console";
import { ChevronDown, ChevronRight, ChevronUp, ExternalLink, Inbox } from "lucide-react";
import * as React from "react";
import { taskMenuItems } from "./action-menus.js";
import { AgentAvatar } from "./agent-logo.js";
import { NavMoreButton } from "./context-menu.js";
import { LeaseActivity, leaseChip } from "./lease-activity.js";
import { Markdown } from "./markdown.js";
import { ProjectMark } from "./project-mark.js";
import { TaskWorkerButtons } from "./task-actions.js";
import { StatusChipLg } from "./task-status.js";
import { ArtifactRow, TimelineList } from "./timeline.js";
import {
  canInterruptLease,
  formatHm,
  formatJst,
  projectDisplayName,
  relativeText,
  titleNumber,
} from "./view.js";
import { WorkloadHistory } from "./workload.js";

/** タスク詳細の読み込み中の形 (Loading.dc.html) */
export function TaskSkeleton() {
  return (
    <div className="page-wrap" aria-busy="true" aria-label="読み込み中">
      <div className="page-inner">
        <div className="sk" style={{ width: 180, height: 12 }} />
        <div className="sk" style={{ width: "55%", height: 30, borderRadius: 12 }} />
        <div style={{ display: "flex", gap: 8 }}>
          <div className="sk" style={{ width: 90, height: 26, borderRadius: 999 }} />
          <div className="sk" style={{ width: 70, height: 26, borderRadius: 999 }} />
          <div className="sk" style={{ width: 150, height: 14 }} />
        </div>
        <div className="detail-grid">
          <div className="detail-left">
            <div className="section-card surface" aria-hidden="true">
              <div className="sk" style={{ width: 60, height: 12 }} />
              <div className="sk" style={{ width: "92%", height: 14 }} />
              <div className="sk" style={{ width: "78%", height: 14 }} />
              <div className="sk" style={{ width: "64%", height: 14 }} />
            </div>
            <div className="section-card bordered" aria-hidden="true">
              <div className="sk" style={{ width: 60, height: 12 }} />
              <div className="sk" style={{ width: "70%", height: 14 }} />
              <div className="sk" style={{ width: "55%", height: 14 }} />
              <div className="sk" style={{ width: "66%", height: 14 }} />
            </div>
          </div>
          <div className="detail-right">
            <div className="section-card surface tight" aria-hidden="true">
              <div className="sk" style={{ width: 60, height: 12 }} />
              <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
                <div className="sk" style={{ width: 40, height: 40, borderRadius: 999 }} />
                <div className="sk" style={{ width: "50%", height: 14 }} />
              </div>
            </div>
            <div className="section-card bordered tight" aria-hidden="true">
              <div className="sk" style={{ width: 60, height: 12 }} />
              <div className="sk" style={{ width: "80%", height: 14 }} />
              <div className="sk" style={{ width: "70%", height: 14 }} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** タスクの詳細 (Task.dc.html の値) */
export function TaskDetailView({
  detail,
  snapshot,
  now,
}: { detail: ConsoleTaskDetail; snapshot: ConsoleSnapshot; now: Date }) {
  const { task } = detail;
  // FIX-61 (14): 要約があれば先に出し、メモの全文は「全文を見る」で開く
  const [notesOpen, setNotesOpen] = React.useState(false);
  const memoSummary = taskSummary(task.data);
  const project = (snapshot.projects ?? []).find((p) => p.id === task.project_id);
  // 番号は題名の先頭から取る (tsk_ の ID は出さない)。無ければチップ自体を出さない
  const number = titleNumber(task.title);
  const crumbTail = number ?? task.title.slice(0, 20);
  const activeLease = detail.leases.find((l) => l.status === "active") ?? null;
  const primaryLease =
    activeLease ??
    [...detail.leases].sort((a, b) => b.acquired_at.localeCompare(a.acquired_at))[0] ??
    null;
  const owner = primaryLease
    ? ((snapshot.agents ?? []).find((e) => e.id === primaryLease.agent_id) ?? null)
    : null;
  const museUrl =
    activeLease && agentDefinition(owner?.kind ?? "")?.profile?.session === "muse"
      ? activeLease.external_ref?.task_url
      : undefined;
  // 経過は新しい順 (Hub が seq DESC で返す並びをそのまま使う)
  const events = withCurrentStatusRow(task, filterConsoleEvents(detail.events));
  const outputArtifacts = detail.artifacts.filter((a) => a.kind === "commit" || a.kind === "pr");
  const jstDay = (iso: string) =>
    new Intl.DateTimeFormat("ja-JP", {
      timeZone: "Asia/Tokyo",
      year: "numeric",
      month: "numeric",
      day: "numeric",
    }).format(new Date(iso));
  const sameDay = jstDay(task.created_at) === jstDay(now.toISOString());
  return (
    <div className="page-wrap">
      <div className="page-inner">
        <nav className="breadcrumb" aria-label="パンくず">
          {task.project_id ? (
            <a href={routeHash({ kind: "project", projectId: task.project_id })}>
              <ProjectMark project={project} seed={task.project_id} />
              <span className="crumb-name">
                {project ? projectDisplayName(project) : task.project_id}
              </span>
            </a>
          ) : (
            <a href="#/projects/none">
              <Inbox size={14} />
              <span className="crumb-name">未分類</span>
            </a>
          )}
          <ChevronRight size={14} style={{ flex: "none" }} />
          <span className="crumb-tail">{crumbTail}</span>
        </nav>
        <header className="task-head">
          <div
            style={{
              flex: "1 1 480px",
              minWidth: 0,
              display: "flex",
              flexDirection: "column",
              gap: 10,
            }}
          >
            {/* FIX-61 (13): 「…」は題名の行の右端に置く */}
            <div className="task-title-row">
              <h1 className="task-title">{task.title}</h1>
              <div className="task-title-actions">
                {typeof museUrl === "string" && museUrl.length > 0 ? (
                  <a className="btn-pill-surface" href={museUrl}>
                    <ExternalLink size={16} />
                    Muse で開く
                  </a>
                ) : null}
                <NavMoreButton
                  label="タスクのメニュー"
                  items={taskMenuItems(snapshot, task, false)}
                />
              </div>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <StatusChipLg status={task.status} />
              {number ? <span className="mono-chip">{number}</span> : null}
              <span className="head-meta">
                更新 {relativeText(task.updated_at, now)} · 作成{" "}
                {sameDay ? `今日 ${formatHm(task.created_at)}` : formatJst(task.created_at)}
              </span>
            </div>
            <p className="task-now" data-task-now={task.id}>
              <span className="task-now-label">いま</span>
              {taskNowLine(
                task,
                detail.leases,
                detail.artifacts,
                activeLease ? (owner?.name ?? null) : null,
              )}
            </p>
          </div>
        </header>
        <div className="detail-grid">
          <div className="detail-left">
            <section className="section-card surface" aria-label="メモ">
              <h2 className="section-title">メモ</h2>
              {task.notes ? (
                memoSummary ? (
                  <>
                    <p className="activity-summary">{memoSummary}</p>
                    {notesOpen ? (
                      <div className="notes-fold">
                        <div className="notes-fold-inner">
                          <Markdown>{task.notes}</Markdown>
                        </div>
                      </div>
                    ) : null}
                    <button
                      type="button"
                      className="show-full-btn"
                      data-show-notes={task.id}
                      onClick={() => setNotesOpen(!notesOpen)}
                    >
                      {notesOpen ? (
                        <>
                          閉じる
                          <ChevronUp size={14} />
                        </>
                      ) : (
                        <>
                          全文を見る
                          <ChevronDown size={14} />
                        </>
                      )}
                    </button>
                  </>
                ) : (
                  <Markdown>{task.notes}</Markdown>
                )
              ) : (
                <p className="activity-desc">メモはありません</p>
              )}
            </section>
            <WorkloadHistory leases={detail.leases} snapshot={snapshot} taskId={task.id} />
            <section className="section-card bordered" aria-label="経過">
              <h2 className="section-title">経過</h2>
              {events.length === 0 ? (
                <div className="empty-state">
                  <Inbox size={24} />
                  <span>経過はまだありません</span>
                </div>
              ) : (
                <TimelineList
                  events={events}
                  leases={detail.leases}
                  snapshot={snapshot}
                  artifacts={outputArtifacts}
                  withinTask
                />
              )}
            </section>
          </div>
          <div className="detail-right">
            <section className="section-card surface tight" aria-label="担当">
              <h2 className="section-title">担当</h2>
              {primaryLease && owner ? (
                <>
                  <div className="owner-row">
                    <AgentAvatar
                      kind={owner.kind}
                      name={owner.name}
                      className="owner-avatar"
                      size={20}
                    />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div className="owner-name">{owner.name}</div>
                      <div className="owner-sub">
                        {(() => {
                          const host = (snapshot.hosts ?? []).find(
                            (h) => h.id === primaryLease.host_id,
                          );
                          const sshHost =
                            typeof host?.config?.ssh_host === "string"
                              ? host.config.ssh_host
                              : null;
                          return sshHost ? `${sshHost} から操作 · ` : "";
                        })()}
                        {relativeText(primaryLease.acquired_at, now)}に開始
                        {primaryLease.status === "active"
                          ? ""
                          : ` · ${relativeText(primaryLease.updated_at, now)}に閉じた`}
                      </div>
                    </div>
                    {(() => {
                      const chip = leaseChip(primaryLease);
                      return (
                        <span className={`chip ${chip.tone}`}>
                          {chip.icon}
                          {chip.label}
                        </span>
                      );
                    })()}
                  </div>
                  <LeaseActivity lease={primaryLease} now={now} />
                  {activeLease ? (
                    <TaskWorkerButtons
                      key={task.id}
                      taskId={task.id}
                      canStop={canInterruptLease(activeLease, snapshot.agents)}
                      conversation={snapshot.conversation}
                    />
                  ) : null}
                </>
              ) : (
                <div className="empty-state">
                  <Inbox size={24} />
                  <span>担当はまだいません</span>
                </div>
              )}
            </section>
            <section className="section-card bordered tight" aria-label="成果物">
              <h2 className="section-title">成果物</h2>
              {detail.artifacts.length === 0 ? (
                <div className="empty-state">
                  <Inbox size={24} />
                  <span>成果物はまだありません</span>
                </div>
              ) : (
                detail.artifacts.map((a) => (
                  <ArtifactRow key={a.id} artifact={a} snapshot={snapshot} now={now} />
                ))
              )}
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
