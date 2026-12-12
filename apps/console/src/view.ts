// 画面の描画に使う純粋な部品 (CN-11, CN-19〜CN-24)。Hub の値をそのまま見せ、画面で推測や要約を作らない。
// 実際の描画は ui.tsx (Preact) が行い、ここは時刻の整形・様子文・view model だけを置く。
import {
  type ConductorState,
  type ConsoleConversationItem,
  type ConsoleEventItem,
  type ConsoleLeaseItem,
  type ConsolePrItem,
  type ConsoleSnapshot,
  type ConsoleTaskItem,
  conductorUsageLimitUntil,
  conductorWakeText,
  consoleCounts,
  filterConsoleEvents,
  isConductorStale,
  messageDeliveryState,
  routeHash,
  splitBareUrls,
  waitingOnHumanTasks,
} from "@quartetto/core/pure/console";
import { INTERRUPTIBLE_EXECUTOR_KINDS } from "@quartetto/core/pure/executor";
import { type PrReviewStatus, sortForReview } from "@quartetto/core/pure/pr-review";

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

export type ConductorPowerAction = "start" | "stop";

/** 起動・終了を押してから結果が出るまでの間の印 (押した時刻はブラウザの時計) */
export interface ConductorPowerPending {
  action: ConductorPowerAction;
  at: string;
}

/** 見出し行の起動・終了の状態 (ConductorPower.dc.html の 6 つから「頼めなかった」を除いたもの) */
export type ConductorPowerView =
  | { kind: "running" }
  | { kind: "stopped"; at: string }
  | { kind: "stale"; since: string | null }
  | { kind: "stopping" }
  | { kind: "starting" };

const POWER_STOP_TIMEOUT_MS = 60_000;
const POWER_START_TIMEOUT_MS = 3 * 60_000;

export function conductorPowerView(
  conductor: ConductorState | null,
  pending: ConductorPowerPending | null,
  now: Date,
): ConductorPowerView {
  if (pending) return { kind: pending.action === "stop" ? "stopping" : "starting" };
  if (conductor?.stopped_by_human_at) return { kind: "stopped", at: conductor.stopped_by_human_at };
  if (isConductorStale(conductor, now))
    return { kind: "stale", since: conductor?.heartbeat_at ?? null };
  return { kind: "running" };
}

/** 押した後の待ちが終わったか。終わっていなければ null、終わったら失敗の文 (成功なら null) を持つ */
export function settleConductorPower(
  pending: ConductorPowerPending,
  conductor: ConductorState | null,
  events: ConsoleEventItem[],
  now: Date,
): { failure: string | null } | null {
  const at = Date.parse(pending.at);
  const resultType =
    pending.action === "stop" ? "conductor.stop_result" : "conductor.revive_result";
  const result = events.find((e) => e.type === resultType && Date.parse(e.created_at) > at);
  if (result && result.payload?.ok === false) {
    const lines = Array.isArray(result.payload.lines)
      ? result.payload.lines.filter((l): l is string => typeof l === "string")
      : [];
    return { failure: conductorPowerFailureText(pending.action, lines.join("、")) };
  }
  if (pending.action === "stop") {
    if (result) return { failure: null };
    return now.getTime() - at > POWER_STOP_TIMEOUT_MS ? { failure: null } : null;
  }
  const heartbeat = conductor?.heartbeat_at ? Date.parse(conductor.heartbeat_at) : Number.NaN;
  if (Number.isFinite(heartbeat) && heartbeat > at) return { failure: null };
  return now.getTime() - at > POWER_START_TIMEOUT_MS ? { failure: null } : null;
}

/** 頼めなかった理由の 1 行。Hub の error が既に「〜できませんでした」で始まればそのまま使う */
export function conductorPowerFailureText(action: ConductorPowerAction, reason: string): string {
  const label = action === "stop" ? "終了できませんでした" : "起動できませんでした";
  const head = reason.startsWith(label) ? reason : reason ? `${label}（${reason}）` : label;
  return `${head}。もう一度押してください`;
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

/**
 * Console の「止める」を出してよい lease か。lease の実行先の kind が、今の動きだけを止める口
 * (アダプターの interrupt) を持つときだけ出す。実行先が分からなければ出さない
 */
export function canInterruptLease(
  lease: { agent_id: string | null } | null | undefined,
  agents: readonly { id: string; kind: string }[] | undefined,
): boolean {
  if (!lease) return false;
  const agentKind = (agents ?? []).find((e) => e.id === lease.agent_id)?.kind;
  const kind = agentKind === "claude" ? "claude-local" : agentKind;
  return kind !== undefined && INTERRUPTIBLE_EXECUTOR_KINDS.includes(kind);
}

/** 担当の欄の「止める」「現状確認」。どちらも mod がその場で処理し、押した発言への返事を会話に出す */
export type WorkerAction = "stop" | "check";

/** 「止める」「現状確認」を送った結果 (client.tsx が qt-task-worker-sent で知らせる) */
export interface TaskWorkerSent {
  action: WorkerAction;
  state: "sending" | "sent" | "failed";
  /** 送った発言の id。mod の返事の in_reply_to と突き合わせて、押せる形に戻す */
  messageId?: string | null;
  error?: string;
}

/** 押したボタンの文言と、下に出す1行。「済んだ」(taskGoSentLabel) と同じ出し方にする */
export function taskWorkerButtonLabel(action: WorkerAction, locked: boolean): string {
  if (action === "stop") return locked ? "伝えました" : "止める";
  return locked ? "確かめています" : "現状確認";
}
export function taskWorkerSentLabel(sent: TaskWorkerSent): string {
  if (sent.state === "failed")
    return `伝えられませんでした（${sent.error ?? "理由不明"}）。もう一度押してください`;
  if (sent.action === "stop") return "止めるよう伝えました。止めた結果は会話に出ます";
  return "確かめています。結果は会話に出ます";
}

/** 送った直後から mod の返事が会話に届くまで押せなくする。失敗したら、または返事が届いたら押せる */
export function taskWorkerLocked(
  sent: TaskWorkerSent | null | undefined,
  conversation: readonly { kind: string; in_reply_to?: string | null }[],
): boolean {
  if (!sent || sent.state === "failed") return false;
  if (sent.state === "sending") return true;
  if (!sent.messageId) return false;
  return !conversation.some((i) => i.kind === "reply" && i.in_reply_to === sent.messageId);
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

/**
 * 伝言の配達の段階の説明文。画面では文字ではなくアイコンで示し (ui.tsx の MessageBubble)、
 * この文はアイコンの title と aria-label にだけ使う。
 * 3段階 (送信済み → 受け取り（Hub）→ Conductor に届いた) と、遅れ・失敗を出す
 */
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

/** 成果物の行の下の1行に出す ref。URL は長くて行からはみ出すので、ホストだけにする */
export function artifactRefLabel(kind: string, ref: string): string {
  if (/^https?:\/\//.test(ref)) {
    try {
      return new URL(ref).host;
    } catch {
      return ref;
    }
  }
  if (ref.includes("@")) return ref.split("@").at(-1) ?? ref;
  if (kind === "commit" && ref.length > 7) return ref.slice(0, 7);
  return ref;
}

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

/** PR の番号 (owner/repo#123 の 123) */
export function prNumber(ref: string): string | null {
  const m = /#(\d+)$/.exec(ref);
  return m ? (m[1] as string) : null;
}

/** 手本の相対表記 (2時間前) */
export function relativeText(isoStr: string, now: Date): string {
  const mins = Math.max(0, Math.floor((now.getTime() - Date.parse(isoStr)) / 60_000));
  if (mins < 60) return `${mins}分前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}時間前`;
  return `${Math.floor(hours / 24)}日前`;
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

/** 新しいメッセージの札の件数の変化 (ChatNewMessages.dc.html) */
export type NewMessageCountChange =
  | {
      kind: "tail";
      /** 最後の項目が別の項目に替わったか。同じ項目の本文が伸びただけなら false */
      isNewItem: boolean;
      /** 新しい最後の項目が Conductor の発言 (reply) か */
      isConductor: boolean;
      /** 下の方 (一番下から NEAR_BOTTOM_PX 以内) にいるか */
      nearBottom: boolean;
      /** 自分が送った直後の項目か */
      ownSending: boolean;
    }
  | { kind: "returned-to-bottom" };

/**
 * 札に出す件数。N は一番下を離れてから届いた Conductor のメッセージの数。
 * 下の方で届けば自動で送るので数えず、同じ項目が伸びただけでも数えない。
 * 自分が送ったときと一番下に戻ったときは 0 に戻す。
 */
export function nextNewMessageCount(count: number, change: NewMessageCountChange): number {
  if (change.kind === "returned-to-bottom") return 0;
  if (change.ownSending) return 0;
  if (!change.isNewItem) return count;
  if (change.nearBottom) return 0;
  return change.isConductor ? count + 1 : count;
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

/**
 * CN-29: 判断の content を「名前：問い」と説明の欄に分ける。先頭の名前は
 * チップで出すので問いから外す。問いは文で切らず、最初の改行までの全文を
 * 見出しにする (2文の問いも全文)。改行の後ろが説明の欄で、本文にはそれ
 * だけを出す。改行が無ければ全文が問いで、説明は無い
 */
export function parseDecisionContent(content: string): DecisionContent {
  let rest = content.trim();
  let projectName: string | null = null;
  const prefix = /^([^\s：:。．.？?！!]{1,16})[：:](?!\/\/)\s*/.exec(rest);
  if (prefix) {
    projectName = prefix[1] ?? null;
    rest = rest.slice(prefix[0].length);
  }
  const lineEnd = rest.indexOf("\n");
  if (lineEnd >= 0) {
    const question = rest.slice(0, lineEnd).trim();
    const supplement = rest.slice(lineEnd + 1).trim();
    if (question !== "" && supplement !== "") return { projectName, question, supplement };
  }
  return { projectName, question: rest, supplement: null };
}

/**
 * 入口のカードの1行と、判断カードの下の残り・決めた一覧の題名。
 * 問いの最初の文だけを出す (見出しの全文とは分けて、今まで通りにする)
 */
export function decisionTitle(content: string): string {
  const { question } = parseDecisionContent(content);
  const sentenceEnd = sentenceEndOutsideUrls(question);
  if (sentenceEnd >= 0 && sentenceEnd < question.length - 1) {
    return question.slice(0, sentenceEnd + 1).trim();
  }
  return question;
}

/** 文の終わりの記号の位置。URL の中の「.」「?」「!」は文の終わりにしない */
function sentenceEndOutsideUrls(text: string): number {
  for (const piece of splitBareUrls(text)) {
    if (piece.kind === "url") continue;
    const at = piece.text.search(/[。．.？?！!]/);
    if (at >= 0) return piece.start + at;
  }
  return -1;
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
