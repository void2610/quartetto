// 画面の描画に使う純粋な部品 (CN-11, CN-19〜CN-24)。Hub の値をそのまま見せ、画面で推測や要約を作らない。
// 実際の描画は ui.tsx (Preact) が行い、ここは時刻の整形・様子文・view model だけを置く。
import {
  type ConductorState,
  type ConsoleConversationItem,
  type ConsoleEventItem,
  type ConsoleLeaseItem,
  type ConsoleSnapshot,
  type ConsoleTaskItem,
  conductorUsageLimitUntil,
  filterConsoleEvents,
  isConductorStale,
  isStalled,
  isTaskWaitingOnYou,
  isWaitingOnHuman,
  messageDeliveryState,
  routeHash,
  taskSummary,
} from "@quartetto/core/pure/console";

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** 時刻は日本時間で表示する (CN-11) */
export function formatJst(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

/** 時刻を hh:mm (日本時間) で表示する (CN-14, CN-15) */
export function formatHm(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

/** CN-15: Conductor の様子。heartbeat が 5 分より古ければ「止まっている」を目立たせる */
export function conductorStatusText(conductor: ConductorState | null, now: Date): string {
  if (!conductor) return "";
  const limitUntil = conductorUsageLimitUntil(conductor, now);
  if (limitUntil) return `Conductor：上限で止まっている（${formatHm(limitUntil)} まで）`;
  if (isConductorStale(conductor, now)) return "Conductor が止まっている";
  if (conductor.state === "working") {
    return conductor.turn_started_at
      ? `Conductor：作業中（${formatHm(conductor.turn_started_at)} から）`
      : "Conductor：作業中";
  }
  return conductor.turn_completed_at
    ? `Conductor：待機中（最後の返事 ${formatHm(conductor.turn_completed_at)}）`
    : "Conductor：待機中";
}

/** CN-14: 送信の直後に読み直しを待たず一覧へ足すための楽観的な1件 */
/** 送信直後の楽観的な吹き出し。添付は blob URL のサムネイルで出し、送信の成否を持つ */
export interface LocalConversationItem extends ConsoleConversationItem {
  local_attachment_urls?: string[];
  send_state?: "sending" | "failed";
  send_error?: string;
}

/** 判断待ちのカードから送った返信の結果 (client.tsx が送り、カードが表示する) */
export interface TaskNoteSent {
  state: "sending" | "sent" | "failed";
  text: string;
  error?: string;
}

/** カードに出す送信の結果の1行 */
export function taskNoteSentLabel(sent: TaskNoteSent): string {
  if (sent.state === "sending") return `送っています：「${sent.text}」`;
  if (sent.state === "failed")
    return `送れませんでした（${sent.error ?? "理由不明"}）。もう一度送ってください`;
  return `送りました：「${sent.text}」。Conductor に届くと会話に出ます`;
}

/** 判断待ちのカードの「完了にする」を Conductor へ伝えた結果 (client.tsx が送り、カードが表示する) */
export interface TaskGoSent {
  state: "sending" | "sent" | "failed";
  error?: string;
}

/** カードに出す「完了にする」の結果の1行。押した直後から伝えたと出し、二度押させない */
export function taskGoSentLabel(sent: TaskGoSent): string {
  if (sent.state === "failed")
    return `伝えられませんでした（${sent.error ?? "理由不明"}）。もう一度押してください`;
  return "Conductor に完了を伝えました";
}

/** 同じタスクの go を、送っている間と送った後は通さない。送れなかったときだけ戻す */
export function createGoGuard(): { begin(ref: string): boolean; fail(ref: string): void } {
  const started = new Set<string>();
  return {
    begin(ref) {
      if (started.has(ref)) return false;
      started.add(ref);
      return true;
    },
    fail(ref) {
      started.delete(ref);
    },
  };
}

export function optimisticMessage(
  text: string,
  now: Date,
  attachmentUrls: string[] = [],
): LocalConversationItem {
  return {
    kind: "message",
    id: `local_${now.getTime()}`,
    text,
    created_at: now.toISOString(),
    action: "note",
    ref: null,
    picked_at: null,
    source: "console",
    local_attachment_urls: attachmentUrls,
    send_state: "sending",
  };
}

/** 伝言の配達の段階の表示。3段階 (送信済み → 受け取り（Hub）→ Conductor に届いた) と、遅れ・失敗を出す */
export function messageDeliveryLabel(
  item: Pick<
    ConsoleConversationItem,
    "created_at" | "picked_at" | "delivered_at" | "delivery_failed_at"
  >,
  now: Date,
): { text: string; kind: "delivered" | "failed" | "overdue" | "picked" | "sent" } {
  const state = messageDeliveryState(item, now);
  switch (state) {
    case "delivered":
      return {
        text: `送信済み → 受け取り（Hub）→ Conductor に届いた ${formatHm(item.delivered_at as string)}`,
        kind: "delivered",
      };
    case "failed":
      return { text: "届けられませんでした", kind: "failed" };
    case "overdue":
      return { text: "まだ Conductor に届いていません", kind: "overdue" };
    case "picked":
      return { text: "送信済み → 受け取り（Hub）", kind: "picked" };
    default:
      return { text: "送信済み", kind: "sent" };
  }
}

export interface LocalSendState {
  items: LocalConversationItem[];
  error: string | null;
}

/** 最後の更新からの経過時間 */
export function elapsedText(updatedAt: string, now: Date): string {
  const mins = Math.max(0, Math.floor((now.getTime() - Date.parse(updatedAt)) / 60_000));
  if (mins < 60) return `${mins}分前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}時間${mins % 60}分前`;
  return `${Math.floor(hours / 24)}日前`;
}

/** PR の ref (owner/repo#123) から GitHub の PR へのリンクを作る。作れなければ null */
export function prUrl(ref: string): string | null {
  if (ref.startsWith("https://")) return ref;
  const m = /^([^/\s]+)\/([^#\s]+)#(\d+)$/.exec(ref);
  return m ? `https://github.com/${m[1]}/${m[2]}/pull/${m[3]}` : null;
}

export interface SidebarProject {
  id: string | null;
  name: string;
  /** FIX-58: 目印の絵文字。無ければ null (色の四角で出す) */
  emoji: string | null;
  href: string;
  taskCount: number;
  stalledCount: number;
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

export type PanelTab = "you" | "running" | "stopped";

/** あなた待ちの1件。判断のカードは DecisionStack が出すのでここには入れない */
export type PanelYouItem =
  | { kind: "pr"; pr: ConsoleSnapshot["prs"][number]; action: string }
  | { kind: "task"; task: ConsoleTaskItem; action: string }
  | { kind: "worker"; lease: ConsoleLeaseItem; task: ConsoleTaskItem | null; action: string };

export interface PanelLeaseItem {
  lease: ConsoleLeaseItem;
  task: ConsoleTaskItem | null;
  /** 作業中のまま最後の動きから30分変化が無い (止まっているかもの警告を出す) */
  stale: boolean;
}

export interface PanelModel {
  questions: ConsoleSnapshot["agenda"];
  you: PanelYouItem[];
  running: PanelLeaseItem[];
  stopped: PanelLeaseItem[];
  counts: Record<PanelTab, number>;
}

/** Worker が自分では先へ進めない状態 (止まっているに入れる) */
const STOPPED_WORKER_STATUSES = ["failed", "usage_limited"];
/** Worker が作業を終えたか人間を待っていて、動きが無くても止まっているとは言わない状態 */
const NOT_WORKING_STATUSES = ["finished", "needs_input", "failed", "usage_limited"];

function humanAction(task: ConsoleTaskItem | null, fallback: string): string {
  const action = task?.data?.human_action;
  if (typeof action === "string" && action.trim().length > 0) return action.trim();
  return (task ? taskSummary(task.data) : null) ?? fallback;
}

/** 作業中の Worker が最後の動きから30分変化が無いか。終わった・人間待ちの Worker は対象外 */
export function isWorkerStale(lease: ConsoleLeaseItem, now: Date): boolean {
  if (lease.status !== "active") return false;
  if (NOT_WORKING_STATUSES.includes(lease.latest_worker_status ?? "")) return false;
  return lease.last_activity_at ? isStalled(lease.last_activity_at, now) : false;
}

/** Worker が止まっている (失敗・上限・作業中のまま30分動きなし)。人間待ちのタスクかどうかは呼ぶ側が見る */
export function isLeaseStopped(lease: ConsoleLeaseItem, now: Date): boolean {
  if (lease.status !== "active") return false;
  return (
    isWorkerStale(lease, now) || STOPPED_WORKER_STATUSES.includes(lease.latest_worker_status ?? "")
  );
}

/** タスクがパネルの「止まっている」に入るか (プロジェクト画面のチップと左の一覧の目印もこれに合わせる) */
export function isTaskStopped(
  task: ConsoleTaskItem,
  leases: ConsoleLeaseItem[],
  now: Date,
): boolean {
  if (isWaitingOnHuman(task) || isTaskWaitingOnYou(task, leases)) return false;
  return leases.some((l) => l.task_id === task.id && isLeaseStopped(l, now));
}

/** 作業パネルの中身 (docs/design/console-panel.md)。1つのものは1つのタブにだけ入れる */
export function buildPanel(snapshot: ConsoleSnapshot, now: Date): PanelModel {
  const questions = snapshot.agenda.filter(
    (a) => a.status === "open" && a.kind === "question_to_human",
  );
  const taskOf = (id: string | null) => snapshot.tasks.find((t) => t.id === id) ?? null;
  const you: PanelYouItem[] = snapshot.prs
    .filter((p) => p.state === "approved")
    .map((pr) => ({ kind: "pr", pr, action: "GitHub でマージする" }));
  const youTaskIds = new Set<string>();
  for (const task of snapshot.tasks) {
    if (isWaitingOnHuman(task) || isTaskWaitingOnYou(task, snapshot.leases)) {
      youTaskIds.add(task.id);
      you.push({ kind: "task", task, action: humanAction(task, "見て、進めてよいか決める") });
    }
  }
  const running: PanelLeaseItem[] = [];
  const stopped: PanelLeaseItem[] = [];
  for (const lease of snapshot.leases) {
    if (lease.status !== "active") continue;
    if (lease.task_id && youTaskIds.has(lease.task_id)) continue;
    const task = taskOf(lease.task_id);
    if (lease.latest_worker_status === "needs_input") {
      you.push({ kind: "worker", lease, task, action: humanAction(task, "Worker の問いに答える") });
      continue;
    }
    const item = { lease, task, stale: isWorkerStale(lease, now) };
    if (isLeaseStopped(lease, now)) {
      stopped.push(item);
    } else {
      running.push(item);
    }
  }
  return {
    questions,
    you,
    running,
    stopped,
    counts: {
      you: questions.length + you.length,
      running: running.length,
      stopped: stopped.length,
    },
  };
}

export interface ConsoleViewModel {
  counts: Record<PanelTab, number>;
  questions: ConsoleSnapshot["agenda"];
  /** FIX-59: 今回の束で決めたもの (resolved_at 順)。番号と区切りの「決めた」側に使う */
  decidedQuestions: ConsoleSnapshot["agenda"];
  approvedPrs: ConsoleSnapshot["prs"];
  waitingTasks: ConsoleTaskItem[];
  tasksByProject: { project: string; tasks: ConsoleTaskItem[] }[];
  events: ConsoleSnapshot["events"];
  conversation: ConsoleConversationItem[];
  conductor: ConductorState | null;
  conductorText: string;
  conductorStale: boolean;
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
  const approvedPrs = snapshot.prs.filter((p) => p.state === "approved");
  const waitingTasks = snapshot.tasks.filter(isWaitingOnHuman);
  const byProject = new Map<string, ConsoleTaskItem[]>();
  for (const task of snapshot.tasks) {
    const key = task.project_id ?? "(プロジェクトなし)";
    byProject.set(key, [...(byProject.get(key) ?? []), task]);
  }
  const tasks = openTasks(snapshot);
  const panel = buildPanel(snapshot, now);
  const isStopped = (t: ConsoleTaskItem) => isTaskStopped(t, snapshot.leases, now);
  const sidebarProjects: SidebarProject[] = projectsInOrder(snapshot.projects ?? []).map((p) => {
    const own = tasks.filter((t) => t.project_id === p.id);
    return {
      id: p.id,
      name: projectDisplayName(p),
      emoji: projectEmoji(p),
      href: routeHash({ kind: "project", projectId: p.id }),
      taskCount: own.length,
      stalledCount: own.filter(isStopped).length,
    };
  });
  const noneTasks = tasks.filter((t) => t.project_id === null);
  sidebarProjects.push({
    id: null,
    name: "プロジェクト無し",
    emoji: null,
    href: routeHash({ kind: "project-none" }),
    taskCount: noneTasks.length,
    stalledCount: noneTasks.filter(isStopped).length,
  });
  return {
    counts: panel.counts,
    questions,
    decidedQuestions,
    approvedPrs,
    waitingTasks,
    tasksByProject: [...byProject.entries()].map(([project, list]) => ({ project, tasks: list })),
    events: filterConsoleEvents(snapshot.events),
    conversation: (snapshot.conversation ?? []).slice(-50),
    conductor: snapshot.conductor ?? null,
    conductorText: conductorStatusText(snapshot.conductor ?? null, now),
    conductorStale: isConductorStale(snapshot.conductor ?? null, now),
    sidebarProjects,
  };
}

/** 手本の相対表記 (2時間前) */
export function relativeText(isoStr: string, now: Date): string {
  const mins = Math.max(0, Math.floor((now.getTime() - Date.parse(isoStr)) / 60_000));
  if (mins < 60) return `${mins}分前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}時間前`;
  return `${Math.floor(hours / 24)}日前`;
}

const PROJECT_COLORS = ["#0064D4", "#1A7F45", "#B45309", "#D93A3F", "#5B3FD1"];

/** プロジェクトの色は手本のパレットから id のハッシュで決める */
export function projectColor(id: string): string {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PROJECT_COLORS[h % PROJECT_COLORS.length] ?? "#5E6166";
}

export interface MatchSegment {
  text: string;
  hit: boolean;
}

/** 検索で一致した部分を太字に分ける (Search.dc.html)。大文字小文字は区別しない */
/** CN-26: 画像の長い辺が上限に収まる大きさ。既に収まっていればそのまま */
export function fitLongSide(
  width: number,
  height: number,
  max = 2048,
): { width: number; height: number } {
  const long = Math.max(width, height);
  if (long <= max || long === 0) return { width, height };
  const scale = max / long;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** CN-26: 添付を足せるか (伝言1件に最大4枚) */
export function canAddAttachments(current: number, adding: number, max = 4): boolean {
  return current + adding <= max;
}

export function matchSegments(text: string, query: string): MatchSegment[] {
  const q = query.trim().toLowerCase();
  if (!q) return [{ text, hit: false }];
  const idx = text.toLowerCase().indexOf(q);
  if (idx < 0) return [{ text, hit: false }];
  const parts: MatchSegment[] = [];
  if (idx > 0) parts.push({ text: text.slice(0, idx), hit: false });
  parts.push({ text: text.slice(idx, idx + q.length), hit: true });
  if (idx + q.length < text.length) parts.push({ text: text.slice(idx + q.length), hit: false });
  return parts;
}

/** 検索の部分一致 (大文字小文字は区別しない) */
export function includesQuery(text: string, query: string): boolean {
  const q = query.trim().toLowerCase();
  return q.length === 0 || text.toLowerCase().includes(q);
}

/** 検索のパレットを開閉するキー (⌘K / Ctrl+K) */
export function isSearchShortcut(e: { metaKey: boolean; ctrlKey: boolean; key: string }): boolean {
  return (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k";
}

/** 題名の先頭の番号 (「FIX-42：…」の FIX-42、「#198：…」の #198)。番号が無ければ null */
export function titleNumber(title: string): string | null {
  const head = title.split(/[：:]/, 1)[0]?.trim() ?? "";
  return /^([A-Z]+-\d+|#\d+)$/.test(head) ? head : null;
}

/** 会話の一番下からこの距離以内にいれば「一番下を見ている」とする (FIX-52) */
export const NEAR_BOTTOM_PX = 80;

export function isNearBottom(
  el: { scrollTop: number; scrollHeight: number; clientHeight: number },
  threshold = NEAR_BOTTOM_PX,
): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
}

/** 会話の最後の項目の変化の検知キー。件数ではなく id と本文の長さと添付の数で見る (FIX-52: 50 件で切っても、返事が伸びても検知できる) */
export function conversationTailKey(
  items: readonly {
    id: string;
    text?: string | null;
    attachments?: unknown[];
    local_attachment_urls?: string[];
  }[],
): string {
  const last = items[items.length - 1];
  if (!last) return "";
  const attachments = (last.attachments?.length ?? 0) + (last.local_attachment_urls?.length ?? 0);
  return `${last.id}:${last.text?.length ?? 0}:${attachments}`;
}

/** 自分が送った直後の項目か (必ず一番下へ追従する) */
export function isOwnSendingItem(item: { id: string; send_state?: string } | undefined): boolean {
  return !!item && (item.send_state === "sending" || item.id.startsWith("local_"));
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

export interface DecisionContent {
  projectName: string | null;
  question: string;
  supplement: string | null;
}

/** CN-29: 判断の content を「名前：問い。補足」に分ける。先頭の名前はチップで出すので問いから外す */
export function parseDecisionContent(content: string): DecisionContent {
  let rest = content.trim();
  let projectName: string | null = null;
  const prefix = /^([^\s：:。．.？?！!]{1,16})[：:]\s*/.exec(rest);
  if (prefix) {
    projectName = prefix[1] ?? null;
    rest = rest.slice(prefix[0].length);
  }
  const sentenceEnd = rest.search(/[。．.？?！!]/);
  if (sentenceEnd >= 0 && sentenceEnd < rest.length - 1) {
    const question = rest.slice(0, sentenceEnd + 1).trim();
    const supplement = rest.slice(sentenceEnd + 1).trim();
    return { projectName, question, supplement: supplement === "" ? null : supplement };
  }
  return { projectName, question: rest, supplement: null };
}

export interface DecisionOption {
  /** 画面に出す文（おすすめの印を除いたもの） */
  label: string;
  /** answer として送る文（label と同じ） */
  text: string;
  recommended: boolean;
}

const RECOMMENDED_SUFFIX = "（おすすめ）";

/** CN-29: 選択肢の末尾の「（おすすめ）」を印として分け、送る文からは除く */
export function parseDecisionOption(raw: string): DecisionOption {
  const trimmed = raw.trim();
  if (trimmed.endsWith(RECOMMENDED_SUFFIX)) {
    return {
      label: trimmed.slice(0, -RECOMMENDED_SUFFIX.length).trim(),
      text: trimmed.slice(0, -RECOMMENDED_SUFFIX.length).trim(),
      recommended: true,
    };
  }
  return { label: trimmed, text: trimmed, recommended: false };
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
