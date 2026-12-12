// 画面の描画に使う純粋な部品 (CN-11, CN-19〜CN-24)。Hub の値をそのまま見せ、画面で推測や要約を作らない。
import {
  type ConductorState,
  type ConsoleConversationItem,
  type ConsoleEventItem,
  type ConsoleLeaseItem,
  type ConsolePrItem,
  type ConsoleSnapshot,
  type ConsoleTaskItem,
  conductorWakeText,
  consoleCounts,
  filterConsoleEvents,
  isConductorStale,
  routeHash,
  waitingOnHumanTasks,
} from "@quartetto/core/pure/console";
import { type PrReviewStatus, sortForReview } from "@quartetto/core/pure/pr-review";
import { conductorStatusText } from "./conductor-power-state.js";

export {
  escapeHtml,
  formatJst,
  formatHm,
  elapsedText,
  prUrl,
  artifactRefLabel,
  prNumber,
  relativeText,
} from "./view-format.js";
export {
  conductorStatusText,
  type ConductorPowerAction,
  type ConductorPowerPending,
  type ConductorPowerView,
  conductorPowerView,
  settleConductorPower,
  conductorPowerFailureText,
} from "./conductor-power-state.js";
export {
  type LocalConversationItem,
  type TaskNoteSent,
  taskNoteSentLabel,
  type TaskGoSent,
  taskGoSentLabel,
  canInterruptLease,
  type WorkerAction,
  type TaskWorkerSent,
  taskWorkerButtonLabel,
  taskWorkerSentLabel,
  taskWorkerLocked,
  createGoGuard,
  optimisticMessage,
  messageDeliveryLabel,
  type LocalSendState,
} from "./message-state.js";
export {
  type MatchSegment,
  fitLongSide,
  canAddAttachments,
  matchSegments,
  includesQuery,
  isSearchShortcut,
  titleNumber,
} from "./view-search.js";
export {
  NEAR_BOTTOM_PX,
  isNearBottom,
  conversationTailKey,
  isOwnSendingItem,
  type NewMessageCountChange,
  nextNewMessageCount,
  enterKeyAction,
} from "./conversation-scroll.js";
export {
  type DecisionContent,
  parseDecisionContent,
  decisionTitle,
  type DecisionOption,
  parseDecisionOption,
} from "./decision-content.js";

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
  counts: { waiting: number; running: number };
  questions: ConsoleSnapshot["agenda"];
  /** FIX-59: 今回の束で決めたもの (resolved_at 順)。番号と区切りの「決めた」側に使う */
  decidedQuestions: ConsoleSnapshot["agenda"];
  waitingTasks: ConsoleTaskItem[];
  tasksByProject: { project: string; tasks: ConsoleTaskItem[] }[];
  events: ConsoleSnapshot["events"];
  conversation: ConsoleConversationItem[];
  conductor: ConductorState | null;
  conductorText: string;
  conductorStale: boolean;
  /** 今日の起こした回数と推定トークン。古い Hub では空 */
  conductorWakeText: string;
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

export function buildViewModel(snapshot: ConsoleSnapshot, now: Date): ConsoleViewModel {
  const questions = snapshot.agenda.filter(
    (a) => a.status === "open" && a.kind === "question_to_human",
  );
  const decidedQuestions = (snapshot.decided_agenda ?? [])
    .filter((a) => a.status === "done" && a.kind === "question_to_human")
    .slice()
    .sort((a, b) => (a.resolved_at ?? "").localeCompare(b.resolved_at ?? ""));
  const waitingTasks = waitingOnHumanTasks(snapshot.tasks);
  const byProject = new Map<string, ConsoleTaskItem[]>();
  for (const task of snapshot.tasks) {
    const key = task.project_id ?? "(プロジェクトなし)";
    byProject.set(key, [...(byProject.get(key) ?? []), task]);
  }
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
    counts: consoleCounts(snapshot),
    questions,
    decidedQuestions,
    waitingTasks,
    tasksByProject: [...byProject.entries()].map(([project, list]) => ({ project, tasks: list })),
    events: filterConsoleEvents(snapshot.events),
    conversation: (snapshot.conversation ?? []).slice(-50),
    conductor: snapshot.conductor ?? null,
    conductorText: conductorStatusText(snapshot.conductor ?? null, now),
    conductorStale: isConductorStale(snapshot.conductor ?? null, now),
    conductorWakeText: conductorWakeText(snapshot.conductor_wakes),
    sidebarProjects,
  };
}

/** 稼働中のタブに並べる lease。動きが止まっていても active なものはすべて出す */
export function panelRunningLeases(snapshot: ConsoleSnapshot): ConsoleLeaseItem[] {
  return snapshot.leases.filter((l) => l.status === "active");
}

/** レビュー待ち: 開いている PR を状態の順に並べる */
export function panelReviewRows(
  snapshot: ConsoleSnapshot,
): { pr: ConsolePrItem; status: PrReviewStatus }[] {
  return sortForReview(
    snapshot.prs.map((pr) => ({ ...pr, data: { draft: pr.draft, ci: pr.ci } })),
  ).map(({ pr, status }) => ({ pr, status }));
}

/** 最近のタブの数: 直近24時間の出来事の数 */
export function recentEventCount(events: ConsoleEventItem[], now: Date): number {
  const since = now.getTime() - 24 * 60 * 60 * 1000;
  return filterConsoleEvents(events).filter((e) => Date.parse(e.created_at) >= since).length;
}

/**
 * FIX-61 (17): 経過の並びで、同じ lease の worker.status が続けて3件以上
 * 並んだら1行にまとめる (状態の行き来で埋まるのを防ぐ)。まとめた行は
 * 開くと中身をそのまま見られる。Hub のデータは変えない。
 */
export type TimelineGroup =
  | { kind: "single"; event: ConsoleEventItem }
  | { kind: "statusRun"; events: ConsoleEventItem[] };

export function groupTimelineEvents(events: ConsoleEventItem[]): TimelineGroup[] {
  const groups: TimelineGroup[] = [];
  let run: ConsoleEventItem[] = [];
  const flush = () => {
    if (run.length >= 3) groups.push({ kind: "statusRun", events: run });
    else for (const event of run) groups.push({ kind: "single", event });
    run = [];
  };
  for (const ev of events) {
    if (ev.type === "worker.status" && run.length > 0 && run[0]?.lease_id !== ev.lease_id) flush();
    if (ev.type === "worker.status") run.push(ev);
    else {
      flush();
      groups.push({ kind: "single", event: ev });
    }
  }
  flush();
  return groups;
}
