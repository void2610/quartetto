import { prStateOf } from "@quartetto/core/pure/artifact-view";
import {
  type ConsoleSnapshot,
  type ConsoleTaskDetail,
  filterConsoleEvents,
  leaseOwner,
  leaseThreadLink,
  taskNowLine,
  taskSummary,
  withCurrentStatusRow,
} from "@quartetto/core/pure/console";
import { WORKER_TEXT_ARTIFACT_KIND } from "@quartetto/core/pure/report";
import { ExternalLink, GitPullRequest, Inbox } from "lucide-react";
import { taskMenuItems } from "./action-menus.js";
import type { AppProps } from "./app-props.js";
import { NavMoreButton } from "./context-menu.js";
import { FoldedNotes } from "./full-text.js";
import { Markdown } from "./markdown.js";
import { TaskActions } from "./task-actions.js";
import { TaskReport, TaskRequest } from "./task-content.js";
import { useTaskInstructions } from "./task-instructions.js";
import { TaskOwners, taskOwners } from "./task-owners.js";
import { StatusChipLg } from "./task-status.js";
import { ArtifactRow, TimelineList, taskTimeline } from "./timeline.js";
import { formatDateTime, formatHm, prNumber, prUrl, relativeText, titleNumber } from "./view.js";
import { WorkloadHistory } from "./workload.js";

/** タスク詳細の読み込み中の形 */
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

/** レビューの対象が1つに決まるときだけ、その PR を見出しから開けるようにする */
function openPullRequest(artifacts: ConsoleTaskDetail["artifacts"]) {
  const open = artifacts.filter((a) => a.kind === "pr" && prStateOf(a.state) === "open");
  const [pr] = open;
  if (!pr || open.length > 1) return null;
  const url = prUrl(pr.ref);
  const number = prNumber(pr.ref);
  return url && number ? { url, number: `#${number}` } : null;
}

/** タスクの詳細 */
export function TaskDetailView({
  detail,
  snapshot,
  now,
  onSubmitInstruction,
  onReopenTask,
}: {
  detail: ConsoleTaskDetail;
  snapshot: ConsoleSnapshot;
  now: Date;
  onSubmitInstruction?: AppProps["onSubmitInstruction"];
  onReopenTask?: AppProps["onReopenTask"];
}) {
  const { task } = detail;
  // FIX-61 (14): 要約があれば先に出し、メモの全文は「全文を見る」で開く
  const memoSummary = taskSummary(task.data);
  // 番号は題名の先頭から取る (tsk_ の ID は出さない)。無ければチップ自体を出さない
  const number = titleNumber(task.title);
  const activeLeases = detail.leases.filter((l) => l.status === "active" && l.task_id === task.id);
  const activeLease = activeLeases[0] ?? null;
  const primaryLease =
    activeLease ??
    [...detail.leases].sort((a, b) => b.acquired_at.localeCompare(a.acquired_at))[0] ??
    null;
  const owner = primaryLease ? leaseOwner(snapshot, primaryLease) : null;
  const link = leaseThreadLink(snapshot, activeLease);
  const owners = taskOwners(
    detail,
    snapshot,
    activeLeases.length ? activeLeases : primaryLease ? [primaryLease] : [],
  );
  const instructions = useTaskInstructions(detail, owners, onSubmitInstruction);
  const events = withCurrentStatusRow(
    task,
    taskTimeline(filterConsoleEvents(detail.events), instructions.history, owners),
  );
  // 報告の全文は「結果」に出す
  const artifacts = detail.artifacts.filter((a) => a.kind !== WORKER_TEXT_ARTIFACT_KIND);
  const openPr = task.status === "review" ? openPullRequest(artifacts) : null;
  const outputArtifacts = detail.artifacts.filter((a) => a.kind === "commit" || a.kind === "pr");
  const dayOf = (iso: string) =>
    new Intl.DateTimeFormat("ja-JP", {
      year: "numeric",
      month: "numeric",
      day: "numeric",
    }).format(new Date(iso));
  const sameDay = dayOf(task.created_at) === dayOf(now.toISOString());
  return (
    <div className="page-wrap">
      <div className="page-inner">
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
                {openPr ? (
                  <a
                    className="btn-pill-accent"
                    href={openPr.url}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <GitPullRequest size={16} />
                    PR {openPr.number} を開く
                  </a>
                ) : null}
                {link ? (
                  <a className="btn-pill-surface" href={link.url}>
                    <ExternalLink size={16} />
                    {link.label}
                  </a>
                ) : null}
                <NavMoreButton
                  label="タスクのメニュー"
                  buttonRef={instructions.trigger}
                  items={taskMenuItems(snapshot, task, {
                    withinTask: true,
                    instructions: instructions.items,
                  })}
                />
              </div>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <StatusChipLg status={task.status} />
              {number ? <span className="mono-chip">{number}</span> : null}
              <span className="head-meta">
                更新 {relativeText(task.updated_at, now)} · 作成{" "}
                {sameDay ? `今日 ${formatHm(task.created_at)}` : formatDateTime(task.created_at)}
              </span>
            </div>
            <p className="task-now" data-task-now={task.id}>
              <span className="task-now-label">いま</span>
              {taskNowLine(
                task,
                activeLeases,
                detail.artifacts,
                activeLease ? (owner?.name ?? null) : null,
                detail.start,
              )}
            </p>
          </div>
        </header>
        <TaskActions
          task={task}
          running={activeLeases.length > 0}
          onReopenTask={
            detail.start?.status === "queued" || detail.start?.status === "starting"
              ? undefined
              : onReopenTask
          }
        />
        <div className="detail-grid">
          <div className="detail-left">
            <TaskReport detail={detail} now={now} />
            <TaskRequest data={task.data} />
            {task.notes ? (
              <section className="section-card surface" aria-label="メモ">
                <h2 className="section-title">メモ</h2>
                {memoSummary ? (
                  <>
                    <p className="activity-summary">{memoSummary}</p>
                    <FoldedNotes taskId={task.id} notes={task.notes} />
                  </>
                ) : (
                  <Markdown>{task.notes}</Markdown>
                )}
              </section>
            ) : null}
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
            <TaskOwners
              owners={owners}
              now={now}
              instruction={(id) => instructions.actions.get(id)}
            />
            {instructions.dialogs}
            <section className="section-card bordered tight" aria-label="成果物">
              <h2 className="section-title">成果物</h2>
              {artifacts.length === 0 ? (
                <div className="empty-state">
                  <Inbox size={24} />
                  <span>成果物はまだありません</span>
                </div>
              ) : (
                artifacts.map((a) => (
                  <ArtifactRow key={a.id} artifact={a} snapshot={snapshot} now={now} />
                ))
              )}
            </section>
            <WorkloadHistory leases={detail.leases} snapshot={snapshot} taskId={task.id} />
          </div>
        </div>
      </div>
    </div>
  );
}
