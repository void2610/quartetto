import {
  type ConsoleFinishedTasksPage,
  type ConsoleSnapshot,
  type ConsoleTaskItem,
  routeHash,
} from "@quartetto/core/pure/console";
import { ChevronDown, CircleCheck, Inbox, Pencil } from "lucide-react";
import * as React from "react";
import { deletedTaskMessage, openProjectLabelEditor, taskMenuItems } from "./action-menus.js";
import type { AppProps } from "./app-props.js";
import { CtxTarget, NavMoreButton, useUndoableDelete } from "./context-menu.js";
import { StatusChipLg, statusIcon, statusTone } from "./task-status.js";
import { finishedTasksOf, mergeFinishedTasks, projectDisplayName, relativeText } from "./view.js";

/** プロジェクトのタスクの一覧の項目 (左の一覧と同じ形) */
function TaskRow({
  snapshot,
  task,
  now,
  onDeleteTask,
}: {
  snapshot: ConsoleSnapshot;
  task: ConsoleTaskItem;
  now: Date;
  /** プロジェクト画面の進行中の行だけが渡す。渡された行は「…」と「タスクを消す」を出す */
  onDeleteTask?: (task: ConsoleTaskItem) => void;
}) {
  const tone = statusTone(task.status);
  const items = taskMenuItems(
    snapshot,
    task,
    false,
    onDeleteTask ? { onDelete: () => onDeleteTask(task) } : undefined,
  );
  const row = (
    <a
      className="task-row"
      href={routeHash({ kind: "task", taskId: task.id })}
      data-task-row={task.id}
    >
      <span className={`status-circle tone-${tone}`}>{statusIcon(task.status)}</span>
      {/* FIX-61 (11): スマホでは題名とメタを2段に組む (CSS で出し分ける) */}
      <span className="task-row-main">
        <span className="t-title">{task.title}</span>
        <span className="t-meta">
          <StatusChipLg status={task.status} />
          <span className="activity-time">{relativeText(task.updated_at, now)}</span>
        </span>
      </span>
    </a>
  );
  return (
    <CtxTarget label="タスクのメニュー" excerpt={task.title} items={items}>
      {onDeleteTask ? (
        <div className="task-row-wrap">
          {row}
          <NavMoreButton label="タスクのメニュー" items={items} />
        </div>
      ) : (
        row
      )}
    </CtxTarget>
  );
}

/** 終わったタスクの区切り。最初は閉じておき、見出しに件数を出す。開くと20件ずつ読み足せる */
export function FinishedTasksSection({
  snapshot,
  now,
  projectId,
  onLoadFinishedTasks,
  onLoadFinishedTasksCount,
  initialPage,
  localFinished,
}: {
  snapshot: ConsoleSnapshot;
  now: Date;
  projectId: string | null;
  onLoadFinishedTasks?: AppProps["onLoadFinishedTasks"];
  onLoadFinishedTasksCount?: AppProps["onLoadFinishedTasksCount"];
  initialPage?: ConsoleFinishedTasksPage;
  /** この画面で消したタスク。Hub へ送る前から終わったタスクとして出す */
  localFinished?: ConsoleTaskItem[];
}) {
  const fallback = React.useMemo(
    () => finishedTasksOf(snapshot.tasks, projectId),
    [snapshot.tasks, projectId],
  );
  const usingRemote =
    onLoadFinishedTasks !== undefined ||
    onLoadFinishedTasksCount !== undefined ||
    initialPage !== undefined;
  const [open, setOpen] = React.useState(false);
  const [items, setItems] = React.useState<ConsoleTaskItem[]>(initialPage?.tasks ?? []);
  // 件数は null の間は未取得。見出しに 0 件と出すと「無い」と誤読されるため、
  // 読めるまでは件数を出さない (Conductor ご指摘 2026-11-30)
  const [total, setTotal] = React.useState<number | null>(
    initialPage ? initialPage.total : usingRemote ? null : fallback.length,
  );
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const loadedRef = React.useRef(initialPage !== undefined);
  const loadingRef = React.useRef(false);
  const countingRef = React.useRef(false);

  const load = React.useCallback(
    async (offset: number) => {
      if (!onLoadFinishedTasks || loadingRef.current) return;
      loadingRef.current = true;
      setLoading(true);
      setError(null);
      try {
        const page = await onLoadFinishedTasks(projectId, offset);
        loadedRef.current = true;
        setTotal(page.total);
        setItems((prev) => (offset === 0 ? page.tasks : mergeFinishedTasks(prev, page.tasks)));
      } catch {
        setError("読み込めませんでした");
      } finally {
        loadingRef.current = false;
        setLoading(false);
      }
    },
    [onLoadFinishedTasks, projectId],
  );

  // プロジェクト画面を開いたら、件数 (total) だけを先に読んで見出しへ出す。
  // snapshot には入れない。一覧の行は開いたときに取る (件数だけの読み取りが
  // 無い呼び出し元では、最初のページを読むことが件数の先読みを兼ねる)
  React.useEffect(() => {
    if (initialPage !== undefined) return;
    if (onLoadFinishedTasksCount) {
      if (countingRef.current) return;
      countingRef.current = true;
      let cancelled = false;
      onLoadFinishedTasksCount(projectId)
        .then((n) => {
          if (!cancelled) setTotal(n);
        })
        .catch(() => {
          // 件数が読めなくても見出しは件数なしで出し、開いたときに一覧側で読み直す
          countingRef.current = false;
        });
      return () => {
        cancelled = true;
      };
    }
    if (onLoadFinishedTasks) void load(0);
  }, [initialPage, onLoadFinishedTasksCount, onLoadFinishedTasks, load, projectId]);

  const baseItems = usingRemote ? items : fallback;
  const baseTotal = usingRemote ? total : fallback.length;
  const extraFinished = (localFinished ?? []).filter((t) => !baseItems.some((b) => b.id === t.id));
  const shownItems = [...extraFinished, ...baseItems];
  const shownTotal = baseTotal === null ? null : baseTotal + extraFinished.length;
  const hasMore = usingRemote && baseTotal !== null && baseItems.length < baseTotal;
  const remaining = baseTotal === null ? 0 : baseTotal - baseItems.length;

  // 終わったタスクが本当に0件なら、開いても空の区切りは出さない。
  // 進行中の一覧の見やすさを優先し、区切り自体を省く
  if (shownTotal === 0) return null;

  return (
    <section className="finished-tasks" data-finished-tasks>
      <button
        type="button"
        className="decision-done-toggle finished-toggle"
        data-finished-toggle
        aria-expanded={open}
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next && onLoadFinishedTasks && !loadedRef.current) void load(0);
        }}
      >
        <span className="decision-done-check">
          <CircleCheck size={16} />
        </span>
        <span className="decision-done-label">
          {shownTotal === null ? "終わったタスク" : `終わったタスク ${shownTotal} 件`}
        </span>
        <ChevronDown size={16} className={`decision-rest-chevron${open ? " open" : ""}`} />
      </button>
      {open ? (
        <div className="finished-list">
          {shownItems.length === 0 && !loading ? (
            <div className="empty-state">
              <Inbox size={24} />
              <span>終わったタスクはありません</span>
            </div>
          ) : null}
          {shownItems.map((task) => (
            <TaskRow key={task.id} snapshot={snapshot} task={task} now={now} />
          ))}
          {error ? <p className="send-error">{error}</p> : null}
          {loading ? <p className="finished-status">読み込み中…</p> : null}
          {hasMore && !loading ? (
            <button
              type="button"
              className="btn-secondary finished-more"
              data-finished-more
              onClick={() => void load(shownItems.length)}
            >
              もっと見る（あと {remaining} 件）
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

export function ProjectView({
  snapshot,
  now,
  projectId,
  onLoadFinishedTasks,
  onLoadFinishedTasksCount,
  finishedTasks,
  onCancelTask,
}: {
  snapshot: ConsoleSnapshot;
  now: Date;
  projectId: string | null;
  onLoadFinishedTasks?: AppProps["onLoadFinishedTasks"];
  onLoadFinishedTasksCount?: AppProps["onLoadFinishedTasksCount"];
  finishedTasks?: ConsoleFinishedTasksPage;
  onCancelTask?: AppProps["onCancelTask"];
}) {
  const project =
    projectId === null ? null : (snapshot.projects ?? []).find((p) => p.id === projectId);
  const name = projectId === null ? "未分類" : project ? projectDisplayName(project) : projectId;
  const undoable = useUndoableDelete();
  // 消したタスクは Hub へ送る前から一覧から外し、終わったタスクとして出す
  const [deletedTasks, setDeletedTasks] = React.useState<ConsoleTaskItem[]>([]);
  const tasks = snapshot.tasks.filter(
    (t) =>
      t.project_id === projectId &&
      t.status !== "done" &&
      t.status !== "cancelled" &&
      !deletedTasks.some((d) => d.id === t.id),
  );
  const deleteTask = React.useCallback(
    (task: ConsoleTaskItem) => {
      undoable.request({
        message: deletedTaskMessage(task.title),
        remove: () =>
          setDeletedTasks((prev) =>
            prev.some((d) => d.id === task.id) ? prev : [{ ...task, status: "cancelled" }, ...prev],
          ),
        restore: () => setDeletedTasks((prev) => prev.filter((d) => d.id !== task.id)),
        commit: async () => {
          if (!onCancelTask) throw new Error("タスクを消す先がありません");
          await onCancelTask(task.id);
        },
        commitOnLeave: () => {
          if (onCancelTask) void onCancelTask(task.id, true).catch(() => undefined);
        },
      });
    },
    [undoable, onCancelTask],
  );
  return (
    <div className="page-wrap">
      <div className="page-inner">
        <div className="project-head">
          <h1 className="task-title">{name}</h1>
          {project ? (
            <button
              type="button"
              className="project-label-btn"
              data-project-label-open={project.id}
              aria-label="名前と目印を変える"
              onClick={() => openProjectLabelEditor(project.id)}
            >
              <Pencil size={16} />
            </button>
          ) : null}
        </div>
        <div>
          {tasks.length === 0 ? (
            <div className="empty-state">
              <Inbox size={24} />
              <span>タスクはありません</span>
            </div>
          ) : null}
          {tasks.map((task) => (
            <TaskRow
              key={task.id}
              snapshot={snapshot}
              task={task}
              now={now}
              onDeleteTask={onCancelTask ? deleteTask : undefined}
            />
          ))}
        </div>
        <FinishedTasksSection
          key={projectId ?? "none"}
          snapshot={snapshot}
          now={now}
          projectId={projectId}
          onLoadFinishedTasks={onLoadFinishedTasks}
          onLoadFinishedTasksCount={onLoadFinishedTasksCount}
          initialPage={finishedTasks}
          localFinished={deletedTasks.filter((t) => t.project_id === projectId)}
        />
      </div>
    </div>
  );
}
