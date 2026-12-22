import { groupArtifactsByDay } from "@quartetto/core/pure/artifact-view";
import {
  ALL_PROJECTS,
  type ConsoleSnapshot,
  type ConsoleTaskItem,
  routeHash,
} from "@quartetto/core/pure/console";
import { Layers } from "lucide-react";
import * as React from "react";
import type { AppProps } from "./app-props.js";
import { ListEmpty, ListGroup, Page } from "./cards.js";
import { MoreButton, useCursorList } from "./cursor-list.js";
import { ProjectFilter } from "./project-filter.js";
import { PrItem } from "./pull-requests.js";
import {
  WORK_GROUPS,
  WORK_GROUP_LABELS,
  projectsInOrder,
  reviewRows,
  reviewTasksWithoutPr,
  workGroups,
} from "./view.js";
import { WorkItem } from "./work-row.js";

/** 終わっていない作業を、次に何を待っているかで分けて並べる */
export function WorkGroups({
  snapshot,
  now,
  projectId,
  prs = false,
  hidden,
  onDelete,
}: {
  snapshot: ConsoleSnapshot;
  now: Date;
  /** 省略はすべて、null は未分類 */
  projectId?: string | null;
  /** レビュー待ちを、タスクでなく開いている PR で並べる */
  prs?: boolean;
  /** 消した直後で、Hub の返事を待たずに外すタスク */
  hidden?: ReadonlySet<string>;
  onDelete?: (task: ConsoleTaskItem) => void;
}) {
  const groups = workGroups(snapshot, projectId);
  const reviews = prs ? reviewRows(snapshot, projectId) : [];
  if (prs) groups.review = reviewTasksWithoutPr(snapshot, projectId);
  const shown = WORK_GROUPS.map((key) => ({
    key,
    reviews: key === "review" ? reviews : [],
    rows: groups[key].filter(({ task }) => !task || !hidden?.has(task.id)),
  })).filter(({ rows, reviews }) => rows.length + reviews.length > 0);
  if (!shown.length)
    return <ListEmpty icon={<Layers size={16} />}>終わっていない作業はありません</ListEmpty>;
  return shown.map(({ key, rows, reviews }) => (
    <ListGroup
      key={key}
      title={WORK_GROUP_LABELS[key]}
      count={rows.length + reviews.length}
      tone={key === "asking" ? "amber" : undefined}
      data-group={key}
    >
      {reviews.map(({ pr, status }) => (
        <PrItem
          key={pr.id}
          pr={pr}
          status={status}
          snapshot={snapshot}
          now={now}
          hideProject={projectId !== undefined}
        />
      ))}
      {rows.map((row) => (
        <WorkItem
          key={row.lease?.id ?? row.task?.id}
          row={row}
          snapshot={snapshot}
          now={now}
          grouped
          hideProject={projectId !== undefined}
          onDelete={onDelete}
        />
      ))}
    </ListGroup>
  ));
}

function FinishedList({
  snapshot,
  now,
  projectId,
  onLoad,
}: {
  snapshot: ConsoleSnapshot;
  now: Date;
  projectId: string | null;
  onLoad: NonNullable<AppProps["onLoadFinishedTasks"]>;
}) {
  const load = React.useCallback(
    async (offset = 0) => {
      const { tasks, total } = await onLoad(projectId ?? ALL_PROJECTS, offset);
      const next = offset + tasks.length;
      return { items: tasks, next_cursor: tasks.length && next < total ? next : null };
    },
    [onLoad, projectId],
  );
  const { state, loadMore } = useCursorList<ConsoleTaskItem, number>(load);
  // 日付の区切りは終わった日で付ける
  const days = groupArtifactsByDay(
    state.items.map((task) => ({ task, created_at: task.updated_at })),
    now,
  );
  return (
    <>
      {days.map((day) => (
        <ListGroup key={day.label} title={day.label}>
          {day.items.map(({ task }) => (
            <WorkItem key={task.id} row={{ task }} snapshot={snapshot} now={now} grouped />
          ))}
        </ListGroup>
      ))}
      {state.items.length || state.error ? null : (
        <ListEmpty>{state.loading ? "読み込み中…" : "終わった作業はありません"}</ListEmpty>
      )}
      {state.error ? (
        <output className="task-note-sent is-failed">読み込めませんでした（{state.error}）</output>
      ) : null}
      {state.next === null ? null : <MoreButton loading={state.loadingMore} onClick={loadMore} />}
    </>
  );
}

/** タスクの画面。すべてのプロジェクトの作業を1か所で見る */
export function TasksView({
  snapshot,
  now,
  finished,
  onLoadFinishedTasks,
}: {
  snapshot: ConsoleSnapshot;
  now: Date;
  finished: boolean;
  onLoadFinishedTasks?: AppProps["onLoadFinishedTasks"];
}) {
  const [projectId, setProjectId] = React.useState<string | null>(null);
  return (
    <Page name="tasks" narrow>
      <div className="ov-tools">
        <nav className="art-seg" aria-label="タスクの表示">
          {[false, true].map((value) => (
            <a
              key={String(value)}
              className={`art-seg-item${finished === value ? " is-on" : ""}`}
              href={routeHash({ kind: "tasks", finished: value })}
              aria-current={finished === value ? "page" : undefined}
            >
              {value ? "終わった" : "進行中"}
            </a>
          ))}
        </nav>
        <ProjectFilter
          projects={projectsInOrder(snapshot.projects)}
          value={projectId}
          onChange={setProjectId}
        />
      </div>
      <div className="ov-card">
        {finished && onLoadFinishedTasks ? (
          <FinishedList
            snapshot={snapshot}
            now={now}
            projectId={projectId}
            onLoad={onLoadFinishedTasks}
          />
        ) : (
          <WorkGroups snapshot={snapshot} now={now} projectId={projectId ?? undefined} />
        )}
      </div>
    </Page>
  );
}
