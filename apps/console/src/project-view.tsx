import type {
  ConsoleFinishedTasksPage,
  ConsoleSnapshot,
  ConsoleTaskItem,
} from "@quartetto/core/pure/console";
import { ChevronDown, CircleCheck, Inbox } from "lucide-react";
import * as React from "react";
import { deletedTaskMessage } from "./action-menus.js";
import type { AppProps } from "./app-props.js";
import { Page } from "./cards.js";
import { useUndoableDelete } from "./context-menu.js";
import { WorkGroups } from "./tasks-view.js";
import { finishedTasksOf, mergeFinishedTasks } from "./view.js";
import { WorkItem } from "./work-row.js";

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
  // 読めるまでは件数を出さない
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
    <section className="ov-card finished-tasks" data-finished-tasks>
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
            <WorkItem
              key={task.id}
              row={{ task }}
              snapshot={snapshot}
              now={now}
              grouped
              hideProject
            />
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
  const undoable = useUndoableDelete();
  // 消したタスクは Hub へ送る前から一覧から外し、終わったタスクとして出す
  const [deletedTasks, setDeletedTasks] = React.useState<ConsoleTaskItem[]>([]);
  const hidden = React.useMemo(() => new Set(deletedTasks.map((t) => t.id)), [deletedTasks]);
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
    <Page name="project" narrow>
      <div className="ov-column">
        <div className="ov-card">
          <WorkGroups
            snapshot={snapshot}
            now={now}
            projectId={projectId}
            prs
            hidden={hidden}
            onDelete={onCancelTask ? deleteTask : undefined}
          />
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
    </Page>
  );
}
