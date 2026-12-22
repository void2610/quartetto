import { agentKindLabel } from "@quartetto/core/pure/agent-catalog";
import {
  type ConsoleSnapshot,
  type ConsoleTaskItem,
  activityLine,
  isTaskStalled,
  leaseOwner,
  routeHash,
  taskStartNote,
  taskStatusLabel,
  workerStatusLabel,
} from "@quartetto/core/pure/console";
import { taskMenuItems } from "./action-menus.js";
import { CtxTarget, NavMoreButton } from "./context-menu.js";
import { ProjectMark } from "./project-mark.js";
import { statusTone } from "./task-status.js";
import { type WorkRow, isFinishedTask, projectDisplayName, relativeText } from "./view.js";

function rowState(
  { task, lease }: WorkRow,
  snapshot: ConsoleSnapshot,
  now: Date,
): { tone: string; label: string } {
  if (lease) {
    if (lease.asking)
      return { tone: "amber", label: lease.asking.kind === "approval" ? "承認待ち" : "入力待ち" };
    if (task && isTaskStalled(task, [lease], now)) return { tone: "red", label: "停滞中" };
    const status = lease.latest_worker_status;
    const tone = status === "failed" ? "red" : status === "working" || !status ? "blue" : "amber";
    return { tone, label: status ? workerStatusLabel(status) : "開始" };
  }
  const status = task?.status ?? "open";
  const start = task ? taskStartNote(task, snapshot) : null;
  if (start) return { tone: start.kind === "failed" ? "red" : "gray", label: start.label };
  return { tone: statusTone(status), label: taskStatusLabel(status) };
}

/** 見出しを読めば分かる状態。まとまりの中の行では、これと違うときだけ状態を出す */
const USUAL = new Set(["作業中", "開始", "入力待ち", "承認待ち", "開始待ち"]);
const usual = (label: string, task?: ConsoleTaskItem) =>
  USUAL.has(label) ||
  (task?.status !== "cancelled" && label === taskStatusLabel(task?.status ?? ""));

/** 作業の1行。ホーム・タスク・プロジェクトのどの画面でも同じ形で出す */
export function WorkItem({
  row,
  snapshot,
  now,
  grouped = false,
  hideProject = false,
  onDelete,
}: {
  row: WorkRow;
  snapshot: ConsoleSnapshot;
  now: Date;
  /** 状態ごとの見出しの下に並ぶ行 */
  grouped?: boolean;
  /** プロジェクトの画面では、どの行も同じなので名前を省く */
  hideProject?: boolean;
  onDelete?: (task: ConsoleTaskItem) => void;
}) {
  const { task, lease } = row;
  const taskId = task?.id ?? lease?.task_id ?? null;
  const projectId = task ? task.project_id : (lease?.project_id ?? null);
  const project = snapshot.projects.find((p) => p.id === projectId);
  const kind = task?.last_start?.kind;
  const worker = lease
    ? (leaseOwner(snapshot, lease).name ?? lease.agent_id)
    : kind && (snapshot.agents?.find((a) => a.kind === kind)?.name ?? agentKindLabel(kind));
  const host =
    lease && (snapshot.hosts?.find((h) => h.id === lease.host_id)?.name ?? lease.host_id);
  const state = rowState(row, snapshot, now);
  const title = task?.title ?? (taskId ? "タスクを開く" : "マシンの予約");
  const note = lease
    ? (lease.asking?.text.replace(/^承認待ち：/u, "") ?? activityLine(lease.activity_text))
    : ((task && taskStartNote(task, snapshot)?.note) ?? task?.last_start?.summary);
  const at = lease
    ? (lease.last_activity_at ?? lease.latest_worker_status_at ?? lease.acquired_at)
    : task?.updated_at;
  const meta = [
    hideProject ? null : project ? projectDisplayName(project) : (projectId ?? "未分類"),
    worker,
    host,
  ].filter(Boolean);
  const items = task
    ? taskMenuItems(snapshot, task, {
        ...(onDelete && !isFinishedTask(task) ? { onDelete: () => onDelete(task) } : {}),
      })
    : [];
  const link = (
    <a
      className="ov-task"
      href={taskId ? routeHash({ kind: "task", taskId }) : "#/resources"}
      data-task-row={taskId ?? undefined}
    >
      <span className="ov-copy">
        <b>{title}</b>
        {meta.length || at ? (
          <small>
            {hideProject || !projectId ? null : <ProjectMark project={project} seed={projectId} />}
            {meta.join(" · ")}
            {lease ? (
              <span className="ov-since"> · {relativeText(lease.acquired_at, now)}から</span>
            ) : null}
            {at ? (
              <span className="ov-when">
                {meta.length ? " · " : ""}
                {lease ? "最後の動き " : ""}
                {relativeText(at, now)}
              </span>
            ) : null}
          </small>
        ) : null}
        {note && note !== title ? <span className="ov-note">{note}</span> : null}
      </span>
      {grouped && usual(state.label, task) ? null : (
        <span className={`ov-state chip chip-${state.tone}`}>{state.label}</span>
      )}
      {at ? <time dateTime={at}>{relativeText(at, now)}</time> : null}
    </a>
  );
  if (!items.length) return <div className="ov-item">{link}</div>;
  return (
    <CtxTarget label="タスクのメニュー" excerpt={title} items={items}>
      <div className="ov-item">
        {link}
        <NavMoreButton label="タスクのメニュー" items={items} />
      </div>
    </CtxTarget>
  );
}
