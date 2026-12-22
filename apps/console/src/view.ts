// 画面の描画に使う純粋な部品 (CN-11, CN-19〜CN-24)。Hub の値をそのまま見せ、画面で推測や要約を作らない。
import {
  type ConsoleEventItem,
  type ConsoleLeaseItem,
  type ConsolePrItem,
  type ConsoleSnapshot,
  type ConsoleTaskItem,
  askingLeases,
  consoleCounts,
  routeHash,
} from "@quartetto/core/pure/console";
import { type PrReviewStatus, sortForReview } from "@quartetto/core/pure/pr-review";

export {
  escapeHtml,
  formatDateTime,
  formatHm,
  elapsedText,
  prUrl,
  artifactRefLabel,
  prNumber,
  relativeText,
} from "./view-format.js";
export {
  type MatchSegment,
  matchSegments,
  includesQuery,
  isSearchShortcut,
  titleNumber,
} from "./view-search.js";

export interface SidebarProject {
  id: string | null;
  name: string;
  /** FIX-58: 目印の絵文字。無ければ null (色の四角で出す) */
  emoji: string | null;
  href: string;
  taskCount: number;
  /** 左の一覧から隠したか (Hub の projects の hidden_at) */
  hidden: boolean;
}

/** FIX-58: プロジェクトの表示名。display_name があればそれ、無ければ name */
export function projectDisplayName(project: {
  name: string;
  display_name?: string | null;
}): string {
  const display = project.display_name?.trim();
  return display ? display : project.name;
}

/** FIX-58: プロジェクトの目印の絵文字。無ければ null */
export function projectEmoji(project: { emoji?: string | null }): string | null {
  const emoji = project.emoji?.trim();
  return emoji ? emoji : null;
}

export interface ConsoleViewModel {
  counts: { waiting: number; running: number; open: number; reviews: number };
  /** 返事や承認を待って止まっている担当 */
  asking: ConsoleSnapshot["leases"];
  sidebarProjects: SidebarProject[];
}

/** FIX-66: プロジェクトは sort_order の順に出す (同点は Hub の返した順を保つ) */
export function projectsInOrder<T extends { sort_order?: number }>(projects: T[]): T[] {
  return projects
    .map((p, i) => ({ p, i }))
    .sort((a, b) => (a.p.sort_order ?? 0) - (b.p.sort_order ?? 0) || a.i - b.i)
    .map(({ p }) => p);
}

function openTasks(snapshot: ConsoleSnapshot): ConsoleTaskItem[] {
  // Hub の tasks() は done / cancelled を除くが、snapshot の形だけでも同じ数え方にする (CN-23)
  return snapshot.tasks.filter((t) => t.status !== "done" && t.status !== "cancelled");
}

/** 終わったタスクか (done / cancelled) */
export function isFinishedTask(task: ConsoleTaskItem): boolean {
  return task.status === "done" || task.status === "cancelled";
}

/** そのプロジェクトの終わったタスクを updated_at の新しい順に並べる (snapshot だけから作る場合の形) */
export function finishedTasksOf(
  tasks: ConsoleTaskItem[],
  projectId: string | null,
): ConsoleTaskItem[] {
  return tasks
    .filter((t) => t.project_id === projectId && isFinishedTask(t))
    .slice()
    .sort((a, b) =>
      a.updated_at === b.updated_at
        ? b.id.localeCompare(a.id)
        : b.updated_at.localeCompare(a.updated_at),
    );
}

/** 読み足したページを既存の一覧へ足す。同じ id は二重に足さず、順序は既存を保つ */
export function mergeFinishedTasks(
  existing: ConsoleTaskItem[],
  incoming: ConsoleTaskItem[],
): ConsoleTaskItem[] {
  const seen = new Set(existing.map((t) => t.id));
  return [...existing, ...incoming.filter((t) => !seen.has(t.id))];
}

export function buildViewModel(snapshot: ConsoleSnapshot, _now?: Date): ConsoleViewModel {
  const tasks = openTasks(snapshot);
  const sidebarProjects: SidebarProject[] = projectsInOrder(snapshot.projects ?? []).map((p) => {
    const own = tasks.filter((t) => t.project_id === p.id);
    return {
      id: p.id,
      name: projectDisplayName(p),
      emoji: projectEmoji(p),
      href: routeHash({ kind: "project", projectId: p.id }),
      taskCount: own.length,
      hidden: Boolean(p.hidden_at),
    };
  });
  const noneTasks = tasks.filter((t) => t.project_id === null);
  sidebarProjects.push({
    id: null,
    name: "プロジェクト無し",
    emoji: null,
    href: routeHash({ kind: "project-none" }),
    taskCount: noneTasks.length,
    hidden: false,
  });
  return {
    counts: {
      ...consoleCounts(snapshot),
      open: tasks.length,
      reviews: reviewRows(snapshot).length,
    },
    asking: askingLeases(snapshot.leases),
    sidebarProjects,
  };
}

/** 作業の1行。担当が動いていれば lease、まだ・もう動いていなければ task だけを持つ */
export interface WorkRow {
  task?: ConsoleTaskItem;
  lease?: ConsoleLeaseItem;
}

/** 終わっていない作業を、次に何を待っているかで分ける (画面に並べる順) */
export const WORK_GROUPS = ["asking", "running", "queued", "review", "stopped", "open"] as const;
export type WorkGroup = (typeof WORK_GROUPS)[number];

export const WORK_GROUP_LABELS: Record<WorkGroup, string> = {
  asking: "返事待ち",
  running: "実行中",
  queued: "開始待ち",
  review: "レビュー待ち",
  stopped: "止まっている作業",
  open: "未着手",
};

function taskGroup(task: ConsoleTaskItem): WorkGroup {
  // 報告だけで終わった作業は、止まったのではなく、人が読んで閉じるのを待っている
  const reported =
    task.last_start?.status === "finished" && task.last_start.report_status === "done";
  if (task.status === "review" || (task.status === "interrupted" && reported)) return "review";
  if (task.status === "open") return task.last_start?.status === "queued" ? "queued" : "open";
  return "stopped";
}

/** projectId を渡すとそのプロジェクトだけ、null は未分類、省略はすべて */
export function workGroups(
  snapshot: ConsoleSnapshot,
  projectId?: string | null,
): Record<WorkGroup, WorkRow[]> {
  const groups = Object.fromEntries(WORK_GROUPS.map((g) => [g, [] as WorkRow[]])) as Record<
    WorkGroup,
    WorkRow[]
  >;
  const mine = (id: string | null) => projectId === undefined || id === projectId;
  const tasks = new Map(snapshot.tasks.map((t) => [t.id, t]));
  const assigned = new Set<string | null>();
  for (const lease of snapshot.leases) {
    if (lease.status !== "active") continue;
    const task = lease.task_id ? tasks.get(lease.task_id) : undefined;
    assigned.add(lease.task_id);
    if (mine(task ? task.project_id : lease.project_id))
      groups[lease.asking ? "asking" : "running"].push({ task, lease });
  }
  for (const task of openTasks(snapshot))
    if (!assigned.has(task.id) && mine(task.project_id)) groups[taskGroup(task)].push({ task });
  return groups;
}

/** 開いている PR を状態の順に並べる */
export function reviewRows(
  snapshot: ConsoleSnapshot,
  projectId?: string | null,
): { pr: ConsolePrItem; status: PrReviewStatus }[] {
  return sortForReview(
    snapshot.prs
      .filter((pr) => projectId === undefined || pr.project_id === projectId)
      .map((pr) => ({ ...pr, data: { draft: pr.draft, ci: pr.ci } })),
  ).map(({ pr, status }) => ({ pr, status }));
}

/** レビュー待ちなのに、開いている PR が無いタスク。PR の一覧からは見つからない */
export function reviewTasksWithoutPr(
  snapshot: ConsoleSnapshot,
  projectId?: string | null,
): WorkRow[] {
  const linked = new Set(reviewRows(snapshot).map(({ pr }) => pr.task_id));
  return workGroups(snapshot, projectId).review.filter(({ task }) => !linked.has(task?.id ?? null));
}

/** 経過の並びで、続けて3件以上並んだら1行にまとめる種類。まとめた行は開くと中身を見られる */
const TIMELINE_RUNS = new Set(["worker.status", "worker.activity", "artifact"]);

export type TimelineGroup =
  | { kind: "single"; event: ConsoleEventItem }
  | { kind: "run"; events: ConsoleEventItem[] };

export function groupTimelineEvents(events: ConsoleEventItem[]): TimelineGroup[] {
  const groups: TimelineGroup[] = [];
  let run: ConsoleEventItem[] = [];
  const flush = () => {
    if (run.length >= 3) groups.push({ kind: "run", events: run });
    else for (const event of run) groups.push({ kind: "single", event });
    run = [];
  };
  for (const ev of events) {
    if (run[0] && (run[0].type !== ev.type || run[0].lease_id !== ev.lease_id)) flush();
    if (TIMELINE_RUNS.has(ev.type)) run.push(ev);
    else {
      flush();
      groups.push({ kind: "single", event: ev });
    }
  }
  flush();
  return groups;
}

/** Enter の扱い (CN-24 (6)): 変換の確定は無視し、細かいポインタの端末だけ Enter で送る */
export function enterKeyAction(
  e: { key: string; shiftKey: boolean; isComposing?: boolean; keyCode?: number },
  pointerFine: boolean,
): "send" | "newline" | "ignore" {
  if (e.isComposing || e.keyCode === 229) return "ignore";
  if (e.key !== "Enter") return "ignore";
  return !e.shiftKey && pointerFine ? "send" : "newline";
}
