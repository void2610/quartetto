// Console の画面。デザインの手本 (docs/design/console/) の値を正とする。
// 描画は React と shadcn/ui (CN-09)。判定と文言は core と view.ts の純粋関数を使う。
import { agentMissingLabels } from "@quartetto/core/pure/agents-hosts";
import {
  artifactOwnTitle,
  artifactTitle as shownArtifactTitle,
} from "@quartetto/core/pure/artifact-view";
import {
  CONVERSATION_PAGE_SIZE,
  type ConductorState,
  type ConsoleAgendaItem,
  type ConsoleAgendaListPage,
  type ConsoleAgendaListQuery,
  type ConsoleAgentDetail,
  type ConsoleAgentItem,
  type ConsoleArtifactItem,
  type ConsoleArtifactPage,
  type ConsoleArtifactQuery,
  type ConsoleConversationCursor,
  type ConsoleConversationItem,
  type ConsoleConversationPage,
  type ConsoleEventItem,
  type ConsoleExecutorDetail,
  type ConsoleExecutorItem,
  type ConsoleFinishedTasksPage,
  type ConsoleHostDetail,
  type ConsoleHostItem,
  type ConsoleLeaseItem,
  type ConsoleMemoryCreate,
  type ConsoleMemoryData,
  type ConsoleMemoryReviewAnswer,
  type ConsolePrItem,
  type ConsoleProjectItem,
  type ConsoleResourceEventItem,
  type ConsoleRoute,
  type ConsoleSnapshot,
  type ConsoleTaskDetail,
  type ConsoleTaskItem,
  type RecentEventIcon,
  activeLeaseForTask,
  askAboutText,
  closeBareUrls,
  conductorUsageLimitUntil,
  describeRecentEvent,
  explanationsFor,
  filterConsoleEvents,
  isConductorStale,
  joinConversation,
  leaseReleaseReasonText,
  mergeConversationById,
  parseRoute,
  pendingAskRefs,
  routeHash,
  shownWorkerState,
  taskHumanAction,
  taskHumanWhereLabel,
  taskNowLine,
  taskStatusLabel,
  taskSummary,
  taskWhyHuman,
  truncateLines,
  withCurrentStatusRow,
  workerStatusLabel,
} from "@quartetto/core/pure/console";
import { PR_REVIEW_LABELS, type PrReviewStatus } from "@quartetto/core/pure/pr-review";
import {
  mergeVisibleProjectOrder,
  moveVisibleProject,
  visibleProjectIds,
} from "@quartetto/core/pure/project-order";
import {
  type PoolUsage,
  claudePoolUsageOf,
  resetsInCompact,
  sidebarUsageWindows,
  usagePercentOf,
  usageWindowLabel,
  windowLevelOf,
} from "@quartetto/core/pure/usage";
import {
  Activity,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  BookOpen,
  Bot,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleHelp,
  CircleMinus,
  CirclePause,
  CircleX,
  ClipboardList,
  Clock,
  Cloud,
  Code,
  Copy,
  CornerDownLeft,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  Gauge,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  Image as ImageIcon,
  ImagePlus,
  Inbox,
  Laptop,
  Link as LinkIcon,
  LoaderCircle,
  Menu,
  MessageCircle,
  MessageCircleWarning,
  MessageSquare,
  Minus,
  Moon,
  MoreHorizontal,
  Package,
  PanelRight,
  Pencil,
  PencilLine,
  Play,
  Plus,
  Power,
  Reply,
  RotateCcw,
  Search,
  SearchX,
  Send,
  Server,
  Square,
  Tag,
  Trash2,
  TriangleAlert,
  Undo2,
  UserRound,
  X,
} from "lucide-react";
import * as React from "react";
import { createPortal } from "react-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { AgendaView } from "./agenda.js";
import { AgentAvatar } from "./agent-logo.js";
import { ArtifactLine, ArtifactsView, LeaseCardArtifacts } from "./artifacts.js";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "./components/ui/command.js";
import {
  Dialog,
  DialogContentPrimitive,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
} from "./components/ui/dialog.js";
import { ScrollArea } from "./components/ui/scroll-area.js";
import { Sheet, SheetContent, SheetTitle } from "./components/ui/sheet.js";
import { LinkedText } from "./linked-text.js";
import { MemoryView } from "./memory.js";
import { ProjectMark, ProjectTileMark } from "./project-mark.js";
import { apiFetch } from "./session.js";
import { type PanelTab, useSidebarSwipe } from "./swipe.js";
import {
  type ConductorPowerAction,
  type ConductorPowerPending,
  type ConductorPowerView,
  type LocalConversationItem,
  type LocalSendState,
  type TaskGoSent,
  type TaskNoteSent,
  type TaskWorkerSent,
  type WorkerAction,
  artifactRefLabel,
  buildViewModel,
  canInterruptLease,
  conductorPowerView,
  conversationTailKey,
  elapsedText,
  finishedTasksOf,
  formatHm,
  formatJst,
  groupTimelineEvents,
  includesQuery,
  isNearBottom,
  isOwnSendingItem,
  matchSegments,
  mergeFinishedTasks,
  messageDeliveryLabel,
  nextNewMessageCount,
  panelReviewRows,
  panelRunningLeases,
  parseDecisionContent,
  parseDecisionOption,
  prNumber,
  prUrl,
  projectDisplayName,
  projectEmoji,
  projectsInOrder,
  recentEventCount,
  relativeText,
  taskGoSentLabel,
  taskNoteSentLabel,
  taskWorkerButtonLabel,
  taskWorkerLocked,
  taskWorkerSentLabel,
  titleNumber,
} from "./view.js";

/** 開いたときと発言が増えたときに最新の発言までスクロールする */
/** 会話の一番上からこの距離まで来たら古いページを読み足す */
const OLDER_TRIGGER_PX = 80;

/** 会話の中の発言の要素。id は利用者の URL から来るので、セレクタに埋めずに比べる */
function conversationElement(viewport: HTMLElement, id: string): HTMLElement | undefined {
  return Array.from(viewport.querySelectorAll<HTMLElement>("[data-conversation-id]")).find(
    (e) => e.dataset.conversationId === id,
  );
}

function offsetInViewport(viewport: HTMLElement, el: HTMLElement): number {
  return el.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
}

export function scrollToLatest(container: { scrollTop: number; scrollHeight: number }): void {
  container.scrollTop = container.scrollHeight;
}

export interface AppProps {
  snapshot: ConsoleSnapshot;
  now: Date;
  local?: LocalSendState;
  route?: ConsoleRoute | string;
  taskDetail?: ConsoleTaskDetail | null;
  executorDetail?: ConsoleExecutorDetail | null;
  agentDetail?: ConsoleAgentDetail | null;
  hostDetail?: ConsoleHostDetail | null;
  /** 詳細を読み直している間は、その画面の形のスケルトンを出す (Loading.dc.html) */
  detailLoading?: boolean;
  /** CN-26: 送信前の添付 (オブジェクト URL) */
  pendingAttachments?: { url: string }[];
  /** FIX-52: 画像をドラッグしている間の重ね表示 */
  dropActive?: boolean;
  /** 検索のパレット (Search.dc.html) */
  searchOpen?: boolean;
  onSearchOpenChange?: (open: boolean) => void;
  /** タスクの検索 (Hub の searchTasks)。無ければ snapshot から探す */
  onSearchTasks?: (q: string) => Promise<ConsoleTaskItem[]>;
  /** 終わったタスクを Hub から引く (プロジェクト画面を開いたとき)。無ければ snapshot から出す */
  onLoadFinishedTasks?: (
    projectId: string | null,
    offset: number,
  ) => Promise<ConsoleFinishedTasksPage>;
  /** 会話の一番上まで遡ったとき、before より古い1ページを Hub から引く */
  onLoadOlderConversation?: (before: ConsoleConversationCursor) => Promise<ConsoleConversationPage>;
  /** 終わったタスクの件数だけを先に引く (見出し用) */
  onLoadFinishedTasksCount?: (projectId: string | null) => Promise<number>;
  /** 記憶の画面の中身を Hub から引く */
  onLoadMemory?: () => Promise<ConsoleMemoryData>;
  /** 成果物の画面の1ページを引く。無ければ空の画面を出す */
  onLoadArtifacts?: (query: ConsoleArtifactQuery) => Promise<ConsoleArtifactPage>;
  /** 控えの画面の1ページを引く。無ければ空の画面を出す */
  onLoadAgenda?: (query: ConsoleAgendaListQuery) => Promise<ConsoleAgendaListPage>;
  onAnswerMemoryReview?: (id: string, answer: ConsoleMemoryReviewAnswer) => Promise<void>;
  onMemoryInstruction?: (memoryId: string, text: string) => Promise<void>;
  onAddMemory?: (input: ConsoleMemoryCreate) => Promise<void>;
  onDeleteMemory?: (id: string) => Promise<void>;
  onDreamingRun?: () => Promise<void>;
  /** プロジェクト画面でタスクを消す (Hub の取り消し)。6秒の戻せる知らせの後に呼ばれる */
  onCancelTask?: (id: string) => Promise<void>;
  /** 起動・終了を押してから結果が出るまでの印 (client.tsx が持つ) */
  powerPending?: ConductorPowerPending | null;
  /** 起動・終了を頼めなかった理由の 1 行。次に押すまで出す */
  powerFailure?: string | null;
  onConductorPower?: (action: ConductorPowerAction) => void;
  /** 終わったタスクの最初のページ (テストや事前に引いた場合に渡す) */
  finishedTasks?: ConsoleFinishedTasksPage;
  sidebarOpen?: boolean;
  panelOpen?: boolean;
  panelHidden?: boolean;
  composerKey?: number;
  onSidebarOpenChange?: (open: boolean) => void;
  onPanelOpenChange?: (open: boolean) => void;
}

const loadNoArtifacts = async (): Promise<ConsoleArtifactPage> => ({
  items: [],
  counts: null,
  next_cursor: null,
});

const loadNoAgenda = async (): Promise<ConsoleAgendaListPage> => ({
  items: [],
  next_cursor: null,
});

function resolveRoute(route: AppProps["route"]): ConsoleRoute {
  return typeof route === "string" ? parseRoute(route) : (route ?? { kind: "conductor" });
}

/** 担当の欄の「現状確認」「止める」: mod の返事が会話に届くまで押せなくする */
function TaskWorkerButtons({
  taskId,
  canStop,
  conversation,
}: {
  taskId: string;
  canStop: boolean;
  conversation: ConsoleSnapshot["conversation"];
}) {
  const [sent, setSent] = React.useState<Partial<Record<WorkerAction, TaskWorkerSent>>>({});
  React.useEffect(() => {
    const onSent = (e: Event) => {
      const detail = (e as CustomEvent<TaskWorkerSent & { ref: string }>).detail;
      if (detail?.ref === taskId) setSent((cur) => ({ ...cur, [detail.action]: detail }));
    };
    window.addEventListener("qt-task-worker-sent", onSent);
    return () => window.removeEventListener("qt-task-worker-sent", onSent);
  }, [taskId]);
  const actions: WorkerAction[] = canStop ? ["check", "stop"] : ["check"];
  const lines = actions.flatMap((action) => {
    const s = sent[action];
    if (!s) return [];
    const locked = taskWorkerLocked(s, conversation ?? []);
    return s.state === "failed" || locked ? [s] : [];
  });
  return (
    <>
      <fieldset className="owner-buttons" aria-label="作業の操作">
        {actions.map((action) => {
          const locked = taskWorkerLocked(sent[action], conversation ?? []);
          return (
            <button
              key={action}
              type="button"
              className={`owner-btn${action === "stop" ? " danger" : ""}`}
              data-action={action}
              data-ref={taskId}
              disabled={locked}
            >
              {action === "stop" ? <Square size={18} /> : <Activity size={18} />}
              {taskWorkerButtonLabel(action, locked)}
            </button>
          );
        })}
      </fieldset>
      {lines.map((s) => (
        <output
          key={s.action}
          className={`task-note-sent${s.state === "failed" ? " is-failed" : ""}`}
          data-worker-sent={s.action}
        >
          {taskWorkerSentLabel(s)}
        </output>
      ))}
    </>
  );
}

/** 判断待ちタスクの操作 (WorkPanel.dc.html)。主は「済んだ」、副は「返信」、その他は「…」 */
function WaitingTaskActions({
  task,
  snapshot,
}: { task: ConsoleTaskItem; snapshot: ConsoleSnapshot }) {
  const [replyOpen, setReplyOpen] = React.useState(false);
  const [sent, setSent] = React.useState<(TaskNoteSent & { at: Date }) | null>(null);
  // 送った直後に欄を閉じて結果を出す。何も変わらないと人間が同じ返信を何度も送ってしまう
  React.useEffect(() => {
    const onSent = (e: Event) => {
      const detail = (e as CustomEvent<TaskNoteSent & { ref: string }>).detail;
      if (detail?.ref !== task.id) return;
      setSent({ ...detail, at: new Date() });
      if (detail.state !== "failed") setReplyOpen(false);
    };
    window.addEventListener("qt-task-note-sent", onSent);
    return () => window.removeEventListener("qt-task-note-sent", onSent);
  }, [task.id]);
  const [goSent, setGoSent] = React.useState<TaskGoSent | null>(null);
  React.useEffect(() => {
    const onGo = (e: Event) => {
      const detail = (e as CustomEvent<TaskGoSent & { ref: string }>).detail;
      if (detail?.ref === task.id) setGoSent(detail);
    };
    window.addEventListener("qt-task-go-sent", onGo);
    return () => window.removeEventListener("qt-task-go-sent", onGo);
  }, [task.id]);
  const goLocked = goSent !== null && goSent.state !== "failed";
  const focusInput = () => {
    window.setTimeout(() => {
      document
        .querySelector<HTMLTextAreaElement>(`textarea[data-task-note-input="${task.id}"]`)
        ?.focus();
    }, 50);
  };
  // CN-27: タスクのメニューの「返事を書く」でその場の入力欄を開く
  React.useEffect(() => {
    const onReply = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== task.id) return;
      setReplyOpen(true);
      window.setTimeout(() => {
        document
          .querySelector<HTMLTextAreaElement>(`textarea[data-task-note-input="${task.id}"]`)
          ?.focus();
      }, 50);
    };
    window.addEventListener("qt-task-reply", onReply);
    return () => window.removeEventListener("qt-task-reply", onReply);
  }, [task.id]);
  const doneLabel = typeof task.data?.done_label === "string" ? task.data.done_label : "済んだ";
  return (
    <>
      <div className="panel-actions">
        <button
          type="button"
          className="btn-primary"
          data-action="go"
          data-ref={task.id}
          data-text={doneLabel}
          disabled={goLocked}
        >
          <Check size={16} />
          {goLocked ? "伝えました" : doneLabel}
        </button>
        <button
          type="button"
          className={`btn-secondary${replyOpen ? " is-pressed" : ""}`}
          aria-pressed={replyOpen}
          data-action="task-note-open"
          data-ref={task.id}
          onClick={() => {
            if (!replyOpen) focusInput();
            setReplyOpen(!replyOpen);
          }}
        >
          <Reply size={16} />
          返信
        </button>
        <NavMoreButton label="タスクのメニュー" items={taskMenuItems(snapshot, task, true)} />
      </div>
      {replyOpen ? (
        <form className="panel-reply" onSubmit={(e) => e.preventDefault()}>
          <textarea
            rows={1}
            data-task-note-input={task.id}
            placeholder="返信を書く"
            aria-label="返信を書く"
          />
          <button
            type="button"
            className="panel-reply-send"
            aria-label="返信を送る"
            data-action="task-note"
            data-ref={task.id}
          >
            <ArrowUp size={16} strokeWidth={2.2} />
          </button>
        </form>
      ) : null}
      {goSent ? (
        <output className={`task-note-sent${goSent.state === "failed" ? " is-failed" : ""}`}>
          {taskGoSentLabel(goSent)}
        </output>
      ) : null}
      {sent && sent.state !== "failed" ? (
        <div className="panel-ask panel-reply-sent" data-task-note-sent={task.id}>
          <span className="panel-ask-label">あなたの返信</span>
          <span className="panel-ask-text">{sent.text}</span>
          {sent.state === "sent" ? (
            <span className="panel-reply-state is-delivered">
              <DeliveryStateIcon kind="delivered" label="Conductor に届きました" />
              {`Conductor に届きました · ${formatHm(sent.at.toISOString())}`}
            </span>
          ) : (
            <span className="panel-reply-state">
              <DeliveryStateIcon kind="sending" label="送っています" />
              送っています
            </span>
          )}
        </div>
      ) : null}
      {sent?.state === "failed" ? (
        <output className="task-note-sent is-failed">{taskNoteSentLabel(sent)}</output>
      ) : null}
    </>
  );
}

// ---- 右クリックと長押しのメニュー (CN-27, ContextMenu.dc.html) ----
export interface CtxMenuItem {
  label: string;
  icon: React.ReactNode;
  danger?: boolean;
  separatorBefore?: boolean;
  onSelect: () => void;
}

export interface CtxMenuState {
  items: CtxMenuItem[];
  label: string;
  excerpt?: string;
  x: number;
  y: number;
  sheet: boolean;
  /** 開いた「…」のボタン。開いている間だけ aria-expanded を立てる */
  anchor?: HTMLElement | null;
  /** true なら y を下端として上に開く (パネルの下の行) */
  above?: boolean;
}

const CtxMenuApi = React.createContext<{ open: (state: CtxMenuState) => void }>({
  open: () => undefined,
});

export function useCtxMenu(): { open: (state: CtxMenuState) => void } {
  return React.useContext(CtxMenuApi);
}

/** コピーして「コピーしました」の知らせを出す */
export function copyWithToast(text: string): void {
  void navigator.clipboard?.writeText(text).catch(() => undefined);
  window.dispatchEvent(new CustomEvent<string>("qt-toast", { detail: "コピーしました" }));
}

/** 知らせ (トースト) を出す (CN-27) */
/** 「元に戻す」付きの知らせ。押すと undo を呼ぶ (設定の変更など、すぐ反映するものに使う) */
export function showUndoToast(message: string, undo: () => void): void {
  window.dispatchEvent(new CustomEvent("qt-undo-toast", { detail: { message, undo } }));
}

export function showToast(text: string): void {
  window.dispatchEvent(new CustomEvent<string>("qt-toast", { detail: text }));
}

/** 削除を戻せる知らせを出すまでの秒数。この間は Hub へ送らない */
export const UNDOABLE_DELETE_DELAY_MS = 6000;

export interface UndoableDeleteRequest {
  /** 知らせの文 (例: 「…」を消しました / 記憶を消しました) */
  message: string;
  /** 対象を画面から外す */
  remove: () => void;
  /** 戻すアイコンが押されたときに画面へ戻す */
  restore: () => void;
  /** 6秒たった (または次の削除が来た) ときに Hub へ送る */
  commit: () => Promise<void>;
  /** 送れなかったときに読み直す */
  onFailure?: () => void | Promise<void>;
}

const UndoableDeleteApi = React.createContext<{ request: (req: UndoableDeleteRequest) => void }>({
  request: () => undefined,
});

/** 削除を戻せる知らせの共通の口 (CtxMenuHost が持つ) */
export function useUndoableDelete(): { request: (req: UndoableDeleteRequest) => void } {
  return React.useContext(UndoableDeleteApi);
}

function undoableErrorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** タスクを消した知らせの文。題名はプロジェクト名を除いて短くする (ProjectTasks.dc.html) */
export function deletedTaskMessage(title: string): string {
  const base = title.includes("：") ? title.split("：").slice(1).join("：") : title;
  const short = base.length > 11 ? `${base.slice(0, 11)}…` : base;
  return `「${short}」を消しました`;
}

/** プロジェクトを左の一覧から隠した知らせの文 (ProjectHide.dc.html) */
export function hiddenProjectMessage(name: string): string {
  const short = name.length > 16 ? `${name.slice(0, 16)}…` : name;
  return `「${short}」を一覧から隠しました`;
}

const HIDDEN_PROJECTS_OPEN_KEY = "qt-console:hidden-projects-open";

/** 「隠したプロジェクト」の束を開いているか (端末ごと。読めなければ閉じた形) */
function readHiddenProjectsOpen(): boolean {
  try {
    return window.localStorage.getItem(HIDDEN_PROJECTS_OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

function writeHiddenProjectsOpen(open: boolean): void {
  try {
    window.localStorage.setItem(HIDDEN_PROJECTS_OPEN_KEY, open ? "1" : "0");
  } catch {
    // 保存できない端末では、開き直すたびに閉じた形から始める
  }
}

/** FIX-58: プロジェクトの「名前と目印を変える」画面を開く (AppView が受けて出す) */
export function openProjectLabelEditor(projectId: string): void {
  window.dispatchEvent(new CustomEvent<string>("qt-project-label", { detail: projectId }));
}

export function isCoarsePointer(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches;
}

/** 長押しで開いた後に指を離した click は、指の下の行のリンクや開いたメニューの項目へ届くので捨てる */
function swallowNextClick(): () => void {
  let timer: number | undefined;
  const onClick = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    done();
  };
  // 指を離しても click が来ない端末では、次の操作の click を捨てないよう少し後に外す
  const onPointerUp = () => {
    timer = window.setTimeout(done, 400);
  };
  const done = () => {
    window.clearTimeout(timer);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("pointerdown", done, true);
    document.removeEventListener("pointerup", onPointerUp, true);
  };
  document.addEventListener("click", onClick, true);
  document.addEventListener("pointerdown", done, true);
  document.addEventListener("pointerup", onPointerUp, true);
  return done;
}

/** 引き出しの中で開いたメニューを押しても、引き出しは閉じない */
function keepSheetForCtxMenu(e: Event) {
  if ((e.target as Element | null)?.closest?.(".ctx-menu, .ctx-sheet, [data-ctx-backdrop]")) {
    e.preventDefault();
  }
}

/** 右クリック・長押し (500ms)・Shift+F10 / メニューキーでメニューを開く対象で包む */
export function CtxTarget({
  label,
  excerpt,
  items,
  children,
}: {
  label: string;
  excerpt?: string;
  items: CtxMenuItem[];
  children: React.ReactNode;
}) {
  const api = useCtxMenu();
  const timerRef = React.useRef<number | null>(null);
  const sheetOpenedAtRef = React.useRef(0);
  const releaseClickRef = React.useRef<(() => void) | null>(null);
  React.useEffect(() => () => releaseClickRef.current?.(), []);
  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };
  const openSheet = () => {
    sheetOpenedAtRef.current = Date.now();
    releaseClickRef.current?.();
    releaseClickRef.current = swallowNextClick();
    api.open({ items, label, excerpt, x: 0, y: 0, sheet: true });
  };
  return (
    <div
      style={{ display: "contents" }}
      onContextMenu={(e) => {
        e.preventDefault();
        clearTimer();
        // 長押しで開いた直後の contextmenu は二重に開かない
        if (Date.now() - sheetOpenedAtRef.current < 700) return;
        api.open({ items, label, excerpt, x: e.clientX, y: e.clientY, sheet: false });
      }}
      onPointerDown={(e) => {
        if (e.pointerType === "mouse" || !isCoarsePointer()) return;
        clearTimer();
        timerRef.current = window.setTimeout(openSheet, 500);
      }}
      onPointerUp={clearTimer}
      onPointerMove={clearTimer}
      onPointerLeave={clearTimer}
      onKeyDown={(e) => {
        if (!((e.shiftKey && e.key === "F10") || e.key === "ContextMenu")) return;
        e.preventDefault();
        const rect = (e.target as HTMLElement).getBoundingClientRect();
        if (isCoarsePointer()) openSheet();
        else api.open({ items, label, excerpt, x: rect.left, y: rect.bottom, sheet: false });
      }}
    >
      {children}
    </div>
  );
}

/** 開いているメニューと「コピーしました」の知らせを描く (AppView の内側に置く) */
export function CtxMenuHost({ children }: { children: React.ReactNode }) {
  const [menu, setMenu] = React.useState<CtxMenuState | null>(null);
  const [toast, setToast] = React.useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = React.useState<UndoableDeleteRequest | null>(null);
  const [undoToast, setUndoToast] = React.useState<{ message: string; undo: () => void } | null>(
    null,
  );
  const pendingRef = React.useRef<{ req: UndoableDeleteRequest; timer: number } | null>(null);
  const menuRef = React.useRef<HTMLDivElement>(null);
  const returnFocusRef = React.useRef<Element | null>(null);
  const commitDelete = React.useCallback(async (req: UndoableDeleteRequest) => {
    try {
      await req.commit();
    } catch (err) {
      req.restore();
      setToast(`消せませんでした（${undoableErrorText(err)}）`);
      await req.onFailure?.();
    }
  }, []);
  const undoApi = React.useMemo(
    () => ({
      request: (req: UndoableDeleteRequest) => {
        // 続けて別のものを消したら、前の分はその場で送ってから新しい知らせに替える
        const prev = pendingRef.current;
        if (prev) {
          window.clearTimeout(prev.timer);
          pendingRef.current = null;
          void commitDelete(prev.req);
        }
        req.remove();
        const timer = window.setTimeout(() => {
          pendingRef.current = null;
          setPendingDelete(null);
          void commitDelete(req);
        }, UNDOABLE_DELETE_DELAY_MS);
        pendingRef.current = { req, timer };
        setPendingDelete(req);
      },
    }),
    [commitDelete],
  );
  const undoDelete = React.useCallback(() => {
    const prev = pendingRef.current;
    if (!prev) return;
    window.clearTimeout(prev.timer);
    pendingRef.current = null;
    setPendingDelete(null);
    prev.req.restore();
  }, []);
  React.useEffect(
    () => () => {
      if (pendingRef.current) window.clearTimeout(pendingRef.current.timer);
      pendingRef.current = null;
    },
    [],
  );
  const api = React.useMemo(
    () => ({
      open: (state: CtxMenuState) => {
        returnFocusRef.current = document.activeElement;
        setMenu(state);
      },
    }),
    [],
  );
  React.useEffect(() => {
    const onToast = (e: Event) => setToast((e as CustomEvent<string>).detail);
    window.addEventListener("qt-toast", onToast);
    return () => window.removeEventListener("qt-toast", onToast);
  }, []);
  React.useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 1600);
    return () => window.clearTimeout(t);
  }, [toast]);
  React.useEffect(() => {
    const onUndoToast = (e: Event) =>
      setUndoToast((e as CustomEvent<{ message: string; undo: () => void }>).detail);
    window.addEventListener("qt-undo-toast", onUndoToast);
    return () => window.removeEventListener("qt-undo-toast", onUndoToast);
  }, []);
  React.useEffect(() => {
    if (!undoToast) return;
    const t = window.setTimeout(() => setUndoToast(null), 6000);
    return () => window.clearTimeout(t);
  }, [undoToast]);
  React.useEffect(() => {
    const anchor = menu?.anchor;
    if (!anchor) return;
    anchor.setAttribute("aria-expanded", "true");
    return () => {
      anchor.setAttribute("aria-expanded", "false");
    };
  }, [menu]);
  React.useEffect(() => {
    if (!menu) return;
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>("[data-ctx-item]");
    items?.[0]?.focus();
    const close = () => setMenu(null);
    const onPointerDown = (e: PointerEvent) => {
      // 下から出るメニューの幕は click で閉じる。押した瞬間に消すと、指を離した click が下の行へ抜ける
      if ((e.target as Element | null)?.closest?.("[data-ctx-backdrop]")) return;
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) close();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [menu]);
  const closeAndRun = (item: CtxMenuItem) => {
    setMenu(null);
    (returnFocusRef.current as HTMLElement | null)?.focus?.();
    item.onSelect();
  };
  const onMenuKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      setMenu(null);
      (returnFocusRef.current as HTMLElement | null)?.focus?.();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>("[data-ctx-item]") ?? [],
    );
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      e.key === "ArrowDown"
        ? items[(idx + 1) % items.length]
        : items[(idx - 1 + items.length) % items.length];
    next?.focus();
  };
  const renderItems = () =>
    menu?.items.map((item) => (
      <React.Fragment key={item.label}>
        {item.separatorBefore ? <div className="ctx-sep" aria-hidden="true" /> : null}
        <button
          type="button"
          role="menuitem"
          data-ctx-item
          className={`ctx-item${item.danger ? " danger" : ""}`}
          onClick={() => closeAndRun(item)}
        >
          {item.icon}
          {item.label}
        </button>
      </React.Fragment>
    ));
  return (
    <CtxMenuApi.Provider value={api}>
      <UndoableDeleteApi.Provider value={undoApi}>{children}</UndoableDeleteApi.Provider>
      {menu ? (
        menu.sheet ? (
          <>
            <button
              type="button"
              className="ctx-backdrop"
              aria-label="メニューを閉じる"
              onClick={() => setMenu(null)}
              data-ctx-backdrop
            />
            <div
              className="ctx-sheet"
              role="menu"
              aria-label={menu.label}
              ref={menuRef}
              onKeyDown={onMenuKeyDown}
            >
              <div className="ctx-grab" aria-hidden="true" />
              {menu.excerpt ? <div className="ctx-excerpt">{menu.excerpt}</div> : null}
              {renderItems()}
            </div>
          </>
        ) : (
          <div
            className="ctx-menu"
            role="menu"
            aria-label={menu.label}
            ref={menuRef}
            onKeyDown={onMenuKeyDown}
            style={
              menu.above
                ? {
                    left: Math.max(8, Math.min(menu.x, window.innerWidth - 232)),
                    bottom: Math.max(8, window.innerHeight - menu.y),
                  }
                : {
                    left: Math.max(8, Math.min(menu.x, window.innerWidth - 232)),
                    top: Math.max(
                      8,
                      Math.min(menu.y, window.innerHeight - menu.items.length * 38 - 24),
                    ),
                  }
            }
          >
            {renderItems()}
          </div>
        )
      ) : null}
      {undoToast && !pendingDelete ? (
        <output className="ctx-toast ctx-toast-undo">
          <span>{undoToast.message}</span>
          <button
            type="button"
            className="ctx-toast-undo-btn"
            aria-label="元に戻す"
            title="元に戻す"
            onClick={() => {
              const { undo } = undoToast;
              setUndoToast(null);
              undo();
            }}
          >
            <Undo2 size={18} />
          </button>
        </output>
      ) : pendingDelete ? (
        <output className="ctx-toast ctx-toast-undo">
          <span>{pendingDelete.message}</span>
          <button
            type="button"
            className="ctx-toast-undo-btn"
            aria-label="元に戻す"
            title="元に戻す"
            onClick={undoDelete}
          >
            <Undo2 size={18} />
          </button>
        </output>
      ) : toast ? (
        <output className="ctx-toast">
          <Check size={16} />
          {toast}
        </output>
      ) : null}
    </CtxMenuApi.Provider>
  );
}

/** 発言のメニューの項目 (CN-27 (1)) */
export function messageMenuItems(item: LocalConversationItem): CtxMenuItem[] {
  const text = item.text ?? "";
  const items: CtxMenuItem[] = [
    {
      label: "コピー",
      icon: <Copy size={18} />,
      onSelect: () => copyWithToast(text),
    },
  ];
  if (item.kind === "reply") {
    items.push({
      label: "Markdown でコピー",
      icon: <Code size={18} />,
      onSelect: () => copyWithToast(text),
    });
  }
  items.push({
    label: "引用して返信",
    icon: <Reply size={18} />,
    onSelect: () => {
      window.dispatchEvent(new CustomEvent<string>("qt-quote", { detail: text }));
    },
  });
  const attachment = (item.attachments ?? [])[0];
  if (attachment) {
    items.push({
      label: "画像を開く",
      icon: <ImageIcon size={18} />,
      onSelect: () => {
        // 同じタブで開くと会話と入力中の文が消えるため、新しいタブで開く
        window.open(`/api/attachments/${attachment.id}`, "_blank", "noopener");
      },
    });
  }
  items.push({
    label: "この発言へのリンク",
    icon: <LinkIcon size={18} />,
    separatorBefore: true,
    onSelect: () =>
      copyWithToast(
        `${window.location.origin}${window.location.pathname}#/conductor?message=${item.id}`,
      ),
  });
  return items;
}

/** 発言にマウスを載せたとき吹き出しの下に出る操作の列 (CN-27 (1)) */
export function MessageActions({ item }: { item: LocalConversationItem }) {
  const api = useCtxMenu();
  const items = messageMenuItems(item);
  return (
    <div className="msg-actions" role="toolbar" aria-label="発言の操作">
      <button
        type="button"
        className="msg-action-btn"
        aria-label="コピー"
        onClick={() => copyWithToast(item.text ?? "")}
      >
        <Copy size={16} />
      </button>
      <button
        type="button"
        className="msg-action-btn"
        aria-label="引用して返信"
        onClick={() =>
          window.dispatchEvent(new CustomEvent<string>("qt-quote", { detail: item.text ?? "" }))
        }
      >
        <Reply size={16} />
      </button>
      <button
        type="button"
        className="msg-action-btn"
        aria-label="その他"
        onClick={(e) => {
          const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
          api.open({
            items,
            label: "発言のメニュー",
            excerpt: item.text ?? undefined,
            x: rect.left,
            y: rect.bottom,
            sheet: isCoarsePointer(),
          });
        }}
      >
        <MoreHorizontal size={16} />
      </button>
    </div>
  );
}

/** タスクのメニューの項目 (CN-27 (4)) */
export function taskMenuItems(
  snapshot: ConsoleSnapshot,
  task: ConsoleTaskItem,
  waiting: boolean,
  opts?: { onDelete?: () => void },
): CtxMenuItem[] {
  const href = routeHash({ kind: "task", taskId: task.id });
  const items: CtxMenuItem[] = [
    {
      label: "開く",
      icon: <ArrowRight size={18} />,
      onSelect: () => {
        window.location.hash = href;
      },
    },
    {
      label: "題名をコピー",
      icon: <Copy size={18} />,
      onSelect: () => copyWithToast(task.title),
    },
  ];
  const lease = activeLeaseForTask(task, snapshot.leases);
  const taskUrl =
    typeof lease?.external_ref?.task_url === "string" ? lease.external_ref.task_url : null;
  if (taskUrl) {
    items.push({
      label: "Muse で開く",
      icon: <Bot size={18} />,
      onSelect: () => {
        window.location.href = taskUrl;
      },
    });
  }
  // 現状確認は status を引くだけなので、active な lease があれば実行先を問わずに出す
  if (lease) {
    items.push({
      label: "現状確認",
      icon: <Activity size={18} />,
      separatorBefore: true,
      onSelect: () => {
        window.dispatchEvent(
          new CustomEvent("qt-menu-action", { detail: { action: "check", ref: task.id } }),
        );
      },
    });
  }
  // 止め方 (アダプターの interrupt) の無い実行先の lease には出さない
  if (lease && !waiting && canInterruptLease(lease, snapshot.executors)) {
    items.push({
      label: "止めて",
      icon: <Square size={18} />,
      onSelect: () => {
        window.dispatchEvent(
          new CustomEvent("qt-menu-action", { detail: { action: "stop", ref: task.id } }),
        );
      },
    });
  }
  if (!lease && task.status === "interrupted") {
    const send = (action: "retry" | "note", text?: string) => () => {
      window.dispatchEvent(
        new CustomEvent("qt-menu-action", { detail: { action, ref: task.id, text } }),
      );
    };
    items.push(
      {
        label: "やり直して",
        icon: <RotateCcw size={18} />,
        separatorBefore: true,
        onSelect: send("retry"),
      },
      // 取り消しは Conductor が行うので、頼む言葉として届ける
      {
        label: "取り消す",
        icon: <CircleX size={18} />,
        danger: true,
        onSelect: send("note", "取り消して"),
      },
    );
  }
  if (waiting) {
    items.push(
      {
        label: "詳しく聞く",
        icon: <CircleHelp size={18} />,
        separatorBefore: true,
        onSelect: () => {
          window.dispatchEvent(
            new CustomEvent("qt-menu-action", {
              detail: {
                action: "note",
                ref: task.id,
                text: askAboutText(
                  taskHumanAction(task.data) ?? taskSummary(task.data) ?? task.title,
                ),
              },
            }),
          );
        },
      },
      {
        label: "済んだ",
        icon: <Check size={18} />,
        onSelect: () => {
          window.dispatchEvent(
            new CustomEvent("qt-menu-action", {
              detail: { action: "go", ref: task.id, text: "済んだ" },
            }),
          );
        },
      },
      {
        label: "返事を書く",
        icon: <Reply size={18} />,
        onSelect: () => {
          window.dispatchEvent(new CustomEvent<string>("qt-task-reply", { detail: task.id }));
        },
      },
    );
  }
  // プロジェクト画面の行だけが渡す。終わった・取り消したタスクには出さない
  if (opts?.onDelete && task.status !== "done" && task.status !== "cancelled") {
    items.push({
      label: "タスクを消す",
      icon: <Trash2 size={18} />,
      danger: true,
      separatorBefore: true,
      onSelect: opts.onDelete,
    });
  }
  return items;
}

/** プロジェクトのメニューの項目 (CN-27 (2)) */
export function projectMenuItems(input: {
  id?: string | null;
  name: string;
  href: string;
  repo?: string | null;
}): CtxMenuItem[] {
  const items: CtxMenuItem[] = [];
  // FIX-58: 先頭に「名前と目印を変える」、その下に区切り線
  if (input.id) {
    items.push({
      label: "名前と目印を変える",
      icon: <Pencil size={18} />,
      onSelect: () => openProjectLabelEditor(input.id as string),
    });
  }
  if (input.repo) {
    items.push({
      label: "GitHub で開く",
      icon: <GitBranch size={18} />,
      onSelect: () => {
        window.location.href = `https://github.com/${input.repo}`;
      },
    });
  }
  items.push(
    {
      label: "名前をコピー",
      icon: <Copy size={18} />,
      onSelect: () => copyWithToast(input.name),
    },
    {
      label: "リンクをコピー",
      icon: <LinkIcon size={18} />,
      onSelect: () =>
        copyWithToast(`${window.location.origin}${window.location.pathname}${input.href}`),
    },
  );
  return items;
}

/** 一覧の項目の右端に出る「…」ボタン。押すと右クリックと同じメニューを開く (CN-27 (2)) */
export function NavMoreButton({
  items,
  label,
  above = false,
}: {
  items: CtxMenuItem[];
  label: string;
  /** 下端に近い行では、行の上に「…」の右端へそろえて開く (WorkPanel.dc.html) */
  above?: boolean;
}) {
  const api = useCtxMenu();
  return (
    <button
      type="button"
      className="nav-more"
      aria-label="その他の操作"
      aria-haspopup="menu"
      aria-expanded={false}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        const anchor = e.currentTarget as HTMLElement;
        const rect = anchor.getBoundingClientRect();
        api.open({
          items,
          label,
          x: above ? rect.right + 4 - 224 : rect.left,
          y: above ? rect.top - 6 : rect.bottom,
          sheet: isCoarsePointer(),
          anchor,
          above,
        });
      }}
    >
      <MoreHorizontal size={16} />
    </button>
  );
}

/** 実行先のメニューの項目 (CN-27 (3)) */
export function executorMenuItems(
  snapshot: ConsoleSnapshot,
  executor: ConsoleExecutorItem,
): CtxMenuItem[] {
  const items: CtxMenuItem[] = [
    {
      label: "詳細を開く",
      icon: <Eye size={18} />,
      onSelect: () => {
        window.location.hash = routeHash({ kind: "resource", executorId: executor.id });
      },
    },
    {
      label: "名前をコピー",
      icon: <Copy size={18} />,
      onSelect: () => copyWithToast(executor.name),
    },
  ];
  const active = snapshot.leases.find(
    (l) => l.executor_id === executor.id && l.status === "active" && l.task_id,
  );
  if (active?.task_id) {
    items.push({
      label: "作業中のタスクを開く",
      icon: <ArrowRight size={18} />,
      onSelect: () => {
        window.location.hash = routeHash({ kind: "task", taskId: active.task_id as string });
      },
    });
  }
  return items;
}

/** 画像をページの中の画像ビューアーで開く (ImageViewerHost が受ける) */
export function openImageViewer(src: string): void {
  window.dispatchEvent(new CustomEvent("qt-image-open", { detail: src }));
}

/** 添付画像の小さい見本。押すと別のタブではなく、ページの中で大きく開く */
export function AttachmentThumb({ id, className }: { id: string; className?: string }) {
  const src = `/api/attachments/${id}`;
  return (
    <button
      type="button"
      className={className ? `attachment-thumb ${className}` : "attachment-thumb"}
      aria-label="添付画像を大きく見る"
      data-attachment-thumb={id}
      onClick={(e) => {
        // 判断のカードの行などの、外側の押下で開く操作を起こさない
        e.stopPropagation();
        openImageViewer(src);
      }}
    >
      <img src={src} alt="添付画像" loading="lazy" />
    </button>
  );
}

/** 画像ビューアー。背景・閉じるボタン・Esc で閉じる */
export function ImageViewerHost() {
  const [src, setSrc] = React.useState<string | null>(null);
  React.useEffect(() => {
    const onOpen = (e: Event) => setSrc((e as CustomEvent<string>).detail);
    window.addEventListener("qt-image-open", onOpen);
    return () => window.removeEventListener("qt-image-open", onOpen);
  }, []);
  React.useEffect(() => {
    if (!src) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSrc(null);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [src]);
  if (!src) return null;
  return (
    <dialog open className="image-viewer" aria-label="画像" data-image-viewer>
      <button
        type="button"
        className="image-viewer-backdrop"
        aria-label="背景を押して画像を閉じる"
        onClick={() => setSrc(null)}
      />
      <img src={src} alt="添付画像" />
      <button
        type="button"
        className="image-viewer-close"
        aria-label="画像を閉じる"
        onClick={() => setSrc(null)}
      >
        <X size={20} />
      </button>
    </dialog>
  );
}

export function AttachmentImages({
  attachments,
  className = "bubble-attachments",
}: {
  attachments?: { id: string; mime: string; size: number }[];
  className?: string;
}) {
  const list = attachments ?? [];
  if (list.length === 0) return null;
  return (
    <div className={className}>
      {list.map((a) => (
        <AttachmentThumb key={a.id} id={a.id} />
      ))}
    </div>
  );
}

/** 配達・送信の状態の種類。画面ではアイコンだけで示し、意味は title と aria-label で伝える */
export type DeliveryIconKind = "delivered" | "failed" | "overdue" | "picked" | "sending" | "sent";

/** チャットアプリの慣例に合わせる: 灰の✓=送信済み、灰の✓✓=Hub が受け取った、青の✓✓=Conductor に届いた (既読) */
export function DeliveryStateIcon({ kind, label }: { kind: DeliveryIconKind; label: string }) {
  const icon =
    kind === "sending" || kind === "overdue" ? (
      <Clock size={14} aria-hidden="true" />
    ) : kind === "picked" || kind === "delivered" ? (
      <CheckCheck size={14} aria-hidden="true" />
    ) : kind === "failed" ? (
      <CircleAlert size={14} aria-hidden="true" />
    ) : (
      <Check size={14} aria-hidden="true" />
    );
  return (
    <span
      className={`delivery-state ${kind}`}
      data-delivery-state={kind}
      role="img"
      aria-label={label}
      title={label}
    >
      {icon}
    </span>
  );
}

export function MessageBubble({
  item,
  now = new Date(),
}: {
  item: LocalConversationItem;
  now?: Date;
}) {
  const delivery = messageDeliveryLabel(item, now);
  const from = item.source === "chat" ? " · アプリから" : "";
  const attachments = item.attachments ?? [];
  const localUrls = item.local_attachment_urls ?? [];
  const stateIcon: { kind: DeliveryIconKind; label: string } =
    item.send_state === "sending"
      ? { kind: "sending", label: "送信中" }
      : item.send_state === "failed"
        ? {
            kind: "failed",
            label: item.send_error
              ? `送信に失敗しました：${item.send_error}`
              : "送信に失敗しました",
          }
        : { kind: delivery.kind, label: delivery.text };
  return (
    <CtxTarget
      label="発言のメニュー"
      excerpt={item.text ?? undefined}
      items={messageMenuItems(item)}
    >
      <div className="bubble-row is-message" data-conversation-id={item.id}>
        <div className="bubble bubble-message">
          {localUrls.length > 0 ? (
            <div className="bubble-attachments">
              {localUrls.map((url) => (
                <img key={url} src={url} alt="添付画像" />
              ))}
            </div>
          ) : attachments.length > 0 ? (
            <div className="bubble-attachments">
              {attachments.map((a) => (
                <AttachmentThumb key={a.id} id={a.id} />
              ))}
            </div>
          ) : null}
          {item.text ? <p>{item.text}</p> : null}
        </div>
        <p className="message-meta">
          {formatHm(item.created_at)} ·{" "}
          <DeliveryStateIcon kind={stateIcon.kind} label={stateIcon.label} />
          {from}
        </p>
        <MessageActions item={item} />
      </div>
    </CtxTarget>
  );
}

/** GFM の表は手本の形 (白い面・枠・見出し行) で描き、枠だけ横スクロールにする */
function MarkdownTable({ children }: { children?: React.ReactNode }) {
  return (
    <div className="table-scroll">
      <table>{children}</table>
    </div>
  );
}

/** コードブロックは上に言語名とコピーのボタンを出す */
function MarkdownPre({ children }: { children?: React.ReactNode }) {
  const codeEl = (Array.isArray(children) ? children[0] : children) as
    | React.ReactElement<{ className?: string; children?: React.ReactNode }>
    | undefined;
  const lang = /language-([\w-]+)/.exec(codeEl?.props?.className ?? "")?.[1] ?? "";
  const code = typeof codeEl?.props?.children === "string" ? codeEl.props.children : "";
  return (
    <div>
      <div className="code-head">
        <span>{lang}</span>
        <button
          type="button"
          className="code-copy"
          aria-label="コピー"
          onClick={() => {
            void navigator.clipboard?.writeText(code).catch(() => undefined);
          }}
        >
          <Copy size={14} />
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  );
}

/** Conductor の返事の Markdown。GFM を描き、生の HTML は描かない */
function Markdown({ children }: { children: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{ table: MarkdownTable, pre: MarkdownPre }}
      >
        {closeBareUrls(children)}
      </ReactMarkdown>
    </div>
  );
}

function workerChip(status: string | null): { tone: string; icon: React.ReactNode; label: string } {
  switch (status) {
    case "working":
      return {
        tone: "chip-blue",
        icon: <LoaderCircle size={12} className="spin" />,
        label: workerStatusLabel("working"),
      };
    case "needs_input":
      return {
        tone: "chip-amber",
        icon: <MessageCircle size={12} />,
        label: workerStatusLabel(status),
      };
    case "finished":
      return {
        tone: "chip-green",
        icon: <CircleCheck size={12} />,
        label: workerStatusLabel(status),
      };
    case "failed":
      return { tone: "chip-red", icon: <CircleX size={12} />, label: workerStatusLabel(status) };
    case "usage_limited":
      return {
        tone: "chip-amber",
        icon: <TriangleAlert size={12} />,
        label: workerStatusLabel(status),
      };
    default:
      return {
        tone: "chip-gray",
        icon: <LoaderCircle size={12} className="spin" />,
        label: status ? workerStatusLabel(status) : "開始",
      };
  }
}

/** 閉じた lease は最後の worker.status に関わらず「閉じた」と出す (回るアイコンで作業中に見せない) */
function leaseChip(lease: ConsoleLeaseItem): {
  tone: string;
  icon: React.ReactNode;
  label: string;
} {
  if (lease.status === "active") return workerChip(lease.latest_worker_status);
  return { tone: "chip-gray", icon: <CircleCheck size={12} />, label: "閉じた" };
}

/** 動いている Worker の「いまの作業の1行・最後の動き n分前」 */
export function LeaseActivity({ lease, now }: { lease: ConsoleLeaseItem; now: Date }) {
  // 閉じた lease の「いまの作業」は過去の1行なので出さない (担当のチップが「閉じた」と示す)
  if (lease.status !== "active") return null;
  if (!lease.activity_text && !lease.last_activity_at) return null;
  return (
    <div className="lease-activity" data-lease-activity={lease.id}>
      {lease.activity_text ? (
        <span className="lease-activity-text">{lease.activity_text}</span>
      ) : null}
      {lease.last_activity_at ? (
        <span className="lease-activity-time">
          最後の動き {relativeText(lease.last_activity_at, now)}
        </span>
      ) : null}
    </div>
  );
}

/** lease の開始を Conductor の返事の下に出すカード。lease があるときだけ描く。下にタスクの成果物を3件まで出す */
function LeaseCard({
  lease,
  snapshot,
  now,
}: { lease: ConsoleLeaseItem; snapshot: ConsoleSnapshot; now: Date }) {
  const task = snapshot.tasks.find((t) => t.id === lease.task_id);
  if (!task) return null;
  const executor = (snapshot.executors ?? []).find((e) => e.id === lease.executor_id);
  const executorName = executor?.name ?? lease.executor_id;
  const project = (snapshot.projects ?? []).find((p) => p.id === task.project_id);
  const chip = leaseChip(lease);
  return (
    <div className="lease-card-wrap">
      <CtxTarget
        label="タスクのメニュー"
        excerpt={task.title}
        items={taskMenuItems(snapshot, task, false)}
      >
        <a
          className="lease-card"
          href={routeHash({ kind: "task", taskId: task.id })}
          aria-label={`${task.title} のスレッドを開く`}
        >
          <AgentAvatar
            kind={executor?.kind ?? ""}
            name={executorName}
            className="lease-avatar"
            size={18}
          />
          <div className="lease-main">
            <div className="lease-title">{task.title}</div>
            <div className="lease-sub">
              <span>
                {executorName}
                {project ? ` · ${projectDisplayName(project)}` : ""}
              </span>
              <span className={`chip chip-in-sub ${chip.tone}`}>
                {chip.icon}
                {chip.label}
              </span>
            </div>
          </div>
          <span className={`chip chip-outer ${chip.tone}`}>
            {chip.icon}
            {chip.label}
          </span>
          <span className="open-thread" aria-hidden="true">
            <ChevronRight size={16} />
          </span>
        </a>
      </CtxTarget>
      <LeaseCardArtifacts
        artifacts={lease.artifacts ?? []}
        total={lease.artifact_total ?? 0}
        taskId={task.id}
        repo={project?.repo ?? null}
        now={now}
      />
    </div>
  );
}

function ReplyBubble({
  item,
  leases,
  snapshot,
  now,
}: {
  item: ConsoleConversationItem;
  leases: ConsoleLeaseItem[];
  snapshot: ConsoleSnapshot;
  now: Date;
}) {
  const [expanded, setExpanded] = React.useState(false);
  const full = item.text ?? "";
  const { text: head, truncated } = truncateLines(full, 20);
  return (
    <CtxTarget label="発言のメニュー" excerpt={full} items={messageMenuItems(item)}>
      <div className="reply-row" data-conversation-id={item.id}>
        <div className="reply-avatar" aria-hidden="true">
          <Bot size={18} />
        </div>
        <div className="reply-main">
          <div className="reply-name-row">
            <span className="reply-name">Conductor</span>
            <span className="reply-time">{formatHm(item.created_at)}</span>
          </div>
          <div className="bubble bubble-reply">
            <Markdown>{expanded ? full : head}</Markdown>
            {truncated ? (
              <button
                type="button"
                className="show-full-btn"
                data-show-full
                onClick={() => setExpanded(!expanded)}
              >
                {expanded ? (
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
            ) : null}
            <AttachmentImages attachments={item.attachments} />
            {leases.map((lease) => (
              <LeaseCard key={lease.id} lease={lease} snapshot={snapshot} now={now} />
            ))}
          </div>
          <MessageActions item={item} />
        </div>
      </div>
    </CtxTarget>
  );
}

/** 入力欄 (手本の形)。空のとき送信ボタンは押せない。最大8行まで伸びる */
function Composer({ attachments = [] }: { attachments?: { url: string }[] }) {
  const [text, setText] = React.useState("");
  const areaRef = React.useRef<HTMLTextAreaElement>(null);
  // CN-27: 「引用して返信」は入力欄に「> 」で始まる引用を入れてフォーカスする
  React.useEffect(() => {
    const onQuote = (e: Event) => {
      const quoted = (e as CustomEvent<string>).detail
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
      setText((prev) => (prev ? `${quoted}\n\n${prev}` : `${quoted}\n`));
      requestAnimationFrame(() => areaRef.current?.focus());
    };
    window.addEventListener("qt-quote", onQuote);
    return () => window.removeEventListener("qt-quote", onQuote);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 高さの調整は入力のたびに行う
  React.useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 8 * 24 + 12)}px`;
  }, [text]);
  return (
    <div className="composer">
      {attachments.length > 0 ? (
        <div className="composer-attachments">
          {attachments.map((a, i) => (
            <span className="composer-thumb" key={a.url}>
              <img src={a.url} alt="添付画像" />
              <button
                type="button"
                className="thumb-remove"
                data-remove-attachment={i}
                aria-label="添付を外す"
              >
                <X size={14} />
              </button>
            </span>
          ))}
        </div>
      ) : null}
      <div className="composer-row">
        <label className="attach-button" aria-label="画像を添付">
          <ImagePlus size={20} />
          <input type="file" accept="image/*" multiple hidden data-attach-input />
        </label>
        <textarea
          ref={areaRef}
          data-note-text
          rows={1}
          placeholder="Conductor にメッセージ"
          aria-label="Conductor へのメッセージ"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <button
          type="button"
          className="send-button"
          data-send-note
          aria-label="送信"
          disabled={text.trim().length === 0 && attachments.length === 0}
        >
          <ArrowUp size={18} />
        </button>
      </div>
    </div>
  );
}

/** スマホで会話の上に出るあなた待ちのカード (Waiting.dc.html の手本) */
function WaitingCard({
  snapshot,
  now,
  onOpenWaiting,
}: {
  snapshot: ConsoleSnapshot;
  now: Date;
  onOpenWaiting?: () => void;
}) {
  const vm = buildViewModel(snapshot, now);
  if (vm.counts.waiting === 0) return null;
  // 要約の1行は先頭の問いと、作業の human_action の並び (判断があるときも作業を落とさない)
  const firstQuestion = vm.questions[0]
    ? parseDecisionContent(vm.questions[0].content).question
    : null;
  const names = [
    ...(firstQuestion ? [firstQuestion] : []),
    ...vm.waitingTasks.map((t) => taskHumanAction(t.data) ?? taskSummary(t.data) ?? t.title),
  ].join("、");
  return (
    <button type="button" className="waiting-card" data-waiting-open onClick={onOpenWaiting}>
      <span className="activity-icon amber" style={{ flexBasis: 32, height: 32 }}>
        {vm.waitingTasks.length > 0 ? (
          <UserRound size={16} strokeWidth={2} />
        ) : (
          <CircleHelp size={16} strokeWidth={2} />
        )}
      </span>
      <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 6 }}>
        <span style={{ fontSize: 14, fontWeight: 600, lineHeight: "20px" }}>
          あなた待ちが {vm.counts.waiting} 件
        </span>
        <span style={{ display: "flex", gap: 6 }}>
          {vm.questions.length > 0 ? (
            <span className="waiting-chip">判断 {vm.questions.length} 件</span>
          ) : null}
          {vm.waitingTasks.length > 0 ? (
            <span className="waiting-chip">作業 {vm.waitingTasks.length} 件</span>
          ) : null}
        </span>
        <span
          style={{
            fontSize: 12,
            lineHeight: "16px",
            color: "var(--muted)",
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {names}
        </span>
      </span>
      <ChevronRight size={18} style={{ color: "var(--muted)" }} />
    </button>
  );
}

/** あなた待ちの節の見出し (判断・作業)。件数は入口・タブの数と同じ選び方で数えたもの */
function WaitingSectionHead({ label, count }: { label: string; count: number }) {
  return (
    <div className="waiting-section-head" data-waiting-section={label}>
      <span className="waiting-section-icon" aria-hidden="true">
        {label === "作業" ? (
          <UserRound size={14} strokeWidth={2} />
        ) : (
          <CircleHelp size={14} strokeWidth={2} />
        )}
      </span>
      <span className="waiting-section-label">{label}</span>
      <span className="waiting-section-count">{count} 件</span>
    </div>
  );
}

function Conversation({
  snapshot,
  now,
  local,
  composerKey,
  pendingAttachments,
  onOpenWaiting,
  onLoadOlder,
  messageId,
}: {
  snapshot: ConsoleSnapshot;
  now: Date;
  local?: LocalSendState;
  composerKey?: number;
  pendingAttachments?: { url: string }[];
  onOpenWaiting?: () => void;
  onLoadOlder?: AppProps["onLoadOlderConversation"];
  /** 発言のリンク (#/conductor?message=…) で開いた発言 */
  messageId?: string;
}) {
  const vm = buildViewModel(snapshot, now);
  const latest = [...vm.conversation, ...(local?.items ?? [])].slice(-50);
  // 遡って読み足した発言。最新の50件の窓から押し出された発言もここに残し、つなぎ目を空けない
  const [kept, setKept] = React.useState<ConsoleConversationItem[]>([]);
  const [olderDone, setOlderDone] = React.useState(false);
  const [loadingOlder, setLoadingOlder] = React.useState(false);
  const [olderError, setOlderError] = React.useState<string | null>(null);
  const items: LocalConversationItem[] = kept.length > 0 ? joinConversation(kept, latest) : latest;
  const canLoadOlder =
    onLoadOlder !== undefined && !olderDone && vm.conversation.length >= CONVERSATION_PAGE_SIZE;
  const viewportRef = React.useRef<HTMLDivElement>(null);
  const innerRef = React.useRef<HTMLDivElement>(null);
  // 上にいるときに届いた Conductor のメッセージの数 (札に出す。ChatNewMessages.dc.html)
  const [newMessageCount, setNewMessageCount] = React.useState(0);
  const latestKey = conversationTailKey(vm.conversation);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 最新の会話が変わったときだけ読み足した側へ写す
  React.useEffect(() => {
    if (kept.length === 0) return;
    setKept((prev) => mergeConversationById(prev, vm.conversation));
  }, [latestKey]);
  const loadingOlderRef = React.useRef(false);
  const anchorRef = React.useRef<{ id: string; offset: number } | null>(null);
  const olderStateRef = React.useRef({ items, canLoadOlder, conversation: vm.conversation });
  olderStateRef.current = { items, canLoadOlder, conversation: vm.conversation };
  const loadOlder = React.useCallback(async () => {
    const { items: shown, canLoadOlder: can, conversation } = olderStateRef.current;
    const head = shown[0];
    const viewport = viewportRef.current;
    if (!onLoadOlder || !can || !head || !viewport || loadingOlderRef.current) return;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    setOlderError(null);
    try {
      const page = await onLoadOlder({ created_at: head.created_at, id: head.id });
      const el = conversationElement(viewport, head.id);
      if (el) anchorRef.current = { id: head.id, offset: offsetInViewport(viewport, el) };
      setKept((prev) =>
        mergeConversationById(mergeConversationById(prev, conversation), page.items),
      );
      if (!page.has_more) setOlderDone(true);
    } catch (e) {
      setOlderError(e instanceof Error ? e.message : String(e));
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  }, [onLoadOlder]);
  // 上に足した分だけ下げ、見ていた発言の位置を動かさない
  const headId = items[0]?.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: 先頭の発言が変わったときだけ位置を直す
  React.useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const anchor = anchorRef.current;
    if (!viewport || !anchor) return;
    anchorRef.current = null;
    const el = conversationElement(viewport, anchor.id);
    if (el) viewport.scrollTop += offsetInViewport(viewport, el) - anchor.offset;
  }, [headId]);
  // FIX-52: 件数ではなく最後の項目の変化で追従する。一番下を見ているときだけ動かし、自分が送ったときは必ず動かす
  const tailKey = conversationTailKey(items);
  const lastItem = items[items.length - 1];
  const stickRef = React.useRef(true);
  const prevTailRef = React.useRef<{ tailKey: string; lastId: string | null } | null>(null);
  const loadOlderRef = React.useRef(loadOlder);
  loadOlderRef.current = loadOlder;
  React.useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const onScroll = () => {
      stickRef.current = isNearBottom(viewport);
      // 自分で一番下まで送ったら札を消し、件数を戻す
      if (stickRef.current) {
        setNewMessageCount((count) => nextNewMessageCount(count, { kind: "returned-to-bottom" }));
      }
      if (viewport.scrollTop <= OLDER_TRIGGER_PX) void loadOlderRef.current();
    };
    viewport.addEventListener("scroll", onScroll);
    return () => viewport.removeEventListener("scroll", onScroll);
  }, []);
  // 中身の高さが変わったとき (画像の読み込み、返事が伸びる、待ちの行など)、
  // 下の方にいる人は一番下へ送り続けて置いていかない
  React.useEffect(() => {
    const viewport = viewportRef.current;
    const inner = innerRef.current;
    if (!viewport || !inner || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (stickRef.current) scrollToLatest(viewport);
    });
    observer.observe(inner);
    return () => observer.disconnect();
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 追従は最後の項目のキーが変わったときだけ行う
  React.useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const prev = prevTailRef.current;
    const first = prev === null;
    const changed = prev?.tailKey !== tailKey;
    prevTailRef.current = { tailKey, lastId: lastItem?.id ?? null };
    if (!first && !changed) return;
    const ownSending = isOwnSendingItem(lastItem);
    if (!first) {
      setNewMessageCount((count) =>
        nextNewMessageCount(count, {
          kind: "tail",
          isNewItem: prev.lastId !== (lastItem?.id ?? null),
          isConductor: lastItem?.kind === "reply",
          nearBottom: stickRef.current,
          ownSending,
        }),
      );
    }
    if (first || stickRef.current || ownSending) {
      scrollToLatest(viewport);
      stickRef.current = true;
    }
  }, [tailKey]);
  const goToLatest = React.useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    stickRef.current = true;
    setNewMessageCount((count) => nextNewMessageCount(count, { kind: "returned-to-bottom" }));
    viewport.scrollTo({ top: viewport.scrollHeight, behavior: "smooth" });
  }, []);
  // 発言のリンク: 読み込み済みに無ければ見つかるまで遡り、見つかったらその発言を出す
  const shownMessageRef = React.useRef<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 読み足すたびに探し直す
  React.useEffect(() => {
    if (!messageId || shownMessageRef.current === messageId) return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    const el = conversationElement(viewport, messageId);
    if (el) {
      shownMessageRef.current = messageId;
      el.scrollIntoView?.({ block: "center" });
      stickRef.current = isNearBottom(viewport);
      if (stickRef.current) {
        setNewMessageCount((count) => nextNewMessageCount(count, { kind: "returned-to-bottom" }));
      }
      return;
    }
    if (canLoadOlder && !loadingOlder && !olderError) void loadOlder();
    else if (!canLoadOlder) shownMessageRef.current = messageId;
  }, [messageId, headId, canLoadOlder, loadingOlder, olderError]);
  const conductor = snapshot.conductor ?? null;
  const thinking = conductor?.state === "working" && !isConductorStale(conductor, now);
  return (
    <section className="chat">
      {/* FIX-61 (8): カードの後ろに地の色を敷き、会話が潜り込まないようにする */}
      <div className="waiting-card-zone">
        <WaitingCard snapshot={snapshot} now={now} onOpenWaiting={onOpenWaiting} />
      </div>
      <div className="chat-list-wrap">
        <ScrollArea className="chat-list" data-chat-list viewportRef={viewportRef}>
          <div className="chat-inner" ref={innerRef}>
            {loadingOlder ? (
              <p className="chat-older-status" aria-busy="true" data-older-loading>
                読み込み中…
              </p>
            ) : null}
            {olderError ? <p className="send-error">{olderError}</p> : null}
            {items.length === 0 ? (
              <div className="empty-state">
                <Inbox size={24} />
                <span>会話はまだありません</span>
              </div>
            ) : null}
            {items.map((item, i) => {
              if (item.kind !== "reply")
                return <MessageBubble key={item.id} item={item} now={now} />;
              const prev = items[i - 1];
              const leases = snapshot.leases.filter(
                (l) =>
                  Date.parse(l.acquired_at) <= Date.parse(item.created_at) &&
                  (!prev || Date.parse(l.acquired_at) > Date.parse(prev.created_at)),
              );
              return (
                <ReplyBubble
                  key={item.id}
                  item={item}
                  leases={leases}
                  snapshot={snapshot}
                  now={now}
                />
              );
            })}
            {thinking ? (
              <div className="thinking-row">
                <div className="reply-avatar" aria-hidden="true">
                  <Bot size={18} />
                </div>
                <output className="thinking" aria-label="Conductor が作業中">
                  <span />
                  <span />
                  <span />
                </output>
              </div>
            ) : null}
            {local?.error ? <p className="send-error">送信に失敗しました：{local.error}</p> : null}
          </div>
        </ScrollArea>
        {newMessageCount > 0 ? (
          <button
            type="button"
            className="new-messages-pill"
            aria-label={`新しいメッセージ ${newMessageCount} 件へ移動`}
            onClick={goToLatest}
          >
            ↓ 新しいメッセージ {newMessageCount} 件
          </button>
        ) : null}
      </div>
      <div className="composer-wrap">
        <Composer key={composerKey ?? 0} attachments={pendingAttachments ?? []} />
      </div>
    </section>
  );
}

function statusIcon(status: string): React.ReactNode {
  switch (status) {
    case "in_progress":
      // FIX-61: 進行中は CN-28 (9) のとおり1回転1秒で回す
      return <LoaderCircle size={16} className="spin" />;
    case "waiting":
      return <CircleHelp size={16} />;
    case "review":
      return <Eye size={16} />;
    case "done":
      return <CircleCheck size={16} />;
    case "cancelled":
      return <CircleX size={16} />;
    case "interrupted":
      return <CirclePause size={16} />;
    default:
      return <CircleHelp size={16} />;
  }
}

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

function ProjectView({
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

function taskLabel(task: ConsoleTaskItem): string {
  const raw = task.data?.label ?? task.data?.tag ?? task.data?.ref;
  return typeof raw === "string" && raw.length > 0 ? raw : task.id.slice(0, 8);
}

function statusTone(status: string): string {
  switch (status) {
    case "in_progress":
      return "blue";
    case "waiting":
      return "amber";
    case "review":
      return "violet";
    case "done":
      return "green";
    case "interrupted":
      return "red";
    default:
      return "gray";
  }
}

function StatusChipLg({ status }: { status: string }) {
  const tone = statusTone(status);
  const chipClass =
    tone === "blue"
      ? "chip-blue"
      : tone === "amber"
        ? "chip-amber"
        : tone === "violet"
          ? ""
          : tone === "green"
            ? "chip-green"
            : tone === "red"
              ? "chip-red"
              : "chip-gray";
  const style =
    tone === "violet" ? { background: "var(--violet-bg)", color: "var(--violet)" } : undefined;
  return (
    <span className={`chip chip-lg ${chipClass}`} style={style}>
      <span className="dot" />
      {taskStatusLabel(status)}
    </span>
  );
}

function artifactTitle(artifact: ConsoleArtifactItem): string {
  return shownArtifactTitle({ ...artifact, title: artifactOwnTitle(artifact.data) });
}

/** タスクの詳細の成果物の1行。作業カードの行と同じ形で、機械の記録も kind の名前で出す */
function ArtifactRow({
  artifact,
  snapshot,
  now,
}: { artifact: ConsoleArtifactItem; snapshot: ConsoleSnapshot; now: Date }) {
  const branch = typeof artifact.data?.branch === "string" ? artifact.data.branch : null;
  const project = (snapshot.projects ?? []).find(
    (p) => p.id === artifactProjectId(artifact, snapshot),
  );
  return (
    <ArtifactLine
      artifact={{ ...artifact, title: artifactOwnTitle(artifact.data) }}
      repo={project?.repo ?? null}
      now={now}
      extra={branch}
    />
  );
}

function artifactProjectId(
  artifact: ConsoleArtifactItem,
  snapshot: ConsoleSnapshot,
): string | null {
  const task = snapshot.tasks.find((t) => t.id === artifact.task_id);
  return task?.project_id ?? null;
}

interface TimelineRow {
  icon: React.ReactNode;
  tone: string;
  title: string;
  desc?: string | null;
  typeChip?: string;
}

/** 出来事のアイコン (「最近」と経過で共通) */
function recentEventIconNode(icon: RecentEventIcon, size = 18): React.ReactNode {
  switch (icon) {
    case "check":
      return <CircleCheck size={size} />;
    case "x":
      return <CircleX size={size} />;
    case "input":
      return <MessageCircle size={size} />;
    case "limit":
      return <TriangleAlert size={size} />;
    case "working":
      // 経過と最近の出来事は過去の記録なので、作業中の出来事も回さない
      return <Activity size={size} />;
    case "start":
      return <Play size={size} />;
    case "release":
      return <Square size={size} />;
    case "repo":
      return <GitBranch size={size} />;
    case "pr":
      return <GitPullRequest size={size} />;
    case "send":
      return <Send size={size} />;
    default:
      return <Activity size={size} />;
  }
}

/** 経過の1行 (Task.dc.html)。文・アイコン・色は「最近」と同じ describeRecentEvent で作る */
function timelineRow(
  ev: ConsoleEventItem,
  leases: ConsoleLeaseItem[],
  snapshot: ConsoleSnapshot,
  withinTask: boolean,
): TimelineRow {
  // 詳細側のリース (解放済みなど) も引けるよう、スナップショットへ足してから引く
  const merged: ConsoleSnapshot = {
    ...snapshot,
    leases: [...leases, ...snapshot.leases.filter((l) => !leases.some((d) => d.id === l.id))],
  };
  const view = describeRecentEvent(ev, merged, { withinTask });
  return {
    icon: recentEventIconNode(view.icon, 16),
    tone: view.tone,
    title: view.title,
    desc: view.desc,
    typeChip: view.title === ev.type ? ev.type : undefined,
  };
}

/** 経過の時系列 (2枚目と3枚目で共通)。artifacts を渡すと finished の行に commit 行を添える */
function TimelineList({
  events,
  leases,
  snapshot,
  artifacts,
  withinTask = false,
}: {
  withinTask?: boolean;
  events: ConsoleEventItem[];
  leases: ConsoleLeaseItem[];
  snapshot: ConsoleSnapshot;
  artifacts?: ConsoleArtifactItem[];
}) {
  const finishedIdx = events.findIndex((ev) => {
    const p = ev.payload as { status?: unknown; state?: unknown };
    return ev.type === "worker.status" && (p.status === "finished" || p.state === "finished");
  });
  // FIX-61 (17): 状態の行き来は1行にまとめ、開くと中身が見える
  const [openRuns, setOpenRuns] = React.useState<ReadonlySet<number>>(new Set());
  const groups = groupTimelineEvents(events);
  let cursor = 0;
  const renderRow = (ev: ConsoleEventItem, i: number) => {
    const row = timelineRow(ev, leases, snapshot, withinTask);
    return (
      <li key={ev.seq}>
        <div className="tl-rail">
          <span className={`tl-icon tone-${row.tone}`}>{row.icon}</span>
          {i < events.length - 1 ? <span className="tl-line" /> : null}
        </div>
        <div className="tl-body">
          <div className="tl-head">
            {row.typeChip ? (
              <span className="mono-chip mono-chip-sm">{row.typeChip}</span>
            ) : (
              <span className="tl-title">{row.title}</span>
            )}
            <span className="tl-time">{formatHm(ev.created_at)}</span>
          </div>
          {row.desc ? <p className="tl-desc">{row.desc}</p> : null}
          {artifacts && i === finishedIdx
            ? artifacts.map((a) => (
                <div className="commit-row" key={a.id}>
                  <GitCommitHorizontal size={16} style={{ color: "var(--muted)" }} />
                  <span className="ref">{artifactRefLabel(a.kind, a.ref)}</span>
                  <span
                    style={{
                      minWidth: 0,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {artifactTitle(a)}
                  </span>
                </div>
              ))
            : null}
        </div>
      </li>
    );
  };
  return (
    <ol className="timeline">
      {groups.map((g) => {
        if (g.kind === "single") {
          const i = cursor;
          cursor += 1;
          return renderRow(g.event, i);
        }
        const runEvents = g.events;
        const first = runEvents[0];
        const lastEv = runEvents[runEvents.length - 1];
        if (!first || !lastEv) return null;
        const start = cursor;
        cursor += runEvents.length;
        const open = openRuns.has(first.seq);
        const headRow = timelineRow(first, leases, snapshot, withinTask);
        return (
          <li key={`run-${first.seq}`}>
            <div className="tl-rail">
              <span className={`tl-icon tone-${headRow.tone}`}>{headRow.icon}</span>
              {cursor < events.length ? <span className="tl-line" /> : null}
            </div>
            <div className="tl-body">
              <div className="tl-head">
                <button
                  type="button"
                  className="tl-group-toggle"
                  data-timeline-group={first.seq}
                  aria-expanded={open}
                  onClick={() =>
                    setOpenRuns((prev) => {
                      const next = new Set(prev);
                      if (next.has(first.seq)) next.delete(first.seq);
                      else next.add(first.seq);
                      return next;
                    })
                  }
                >
                  状態が {runEvents.length} 回変わりました
                  {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                </button>
                <span className="tl-time">
                  {formatHm(lastEv.created_at)}〜{formatHm(first.created_at)}
                </span>
              </div>
              {open
                ? runEvents.map((ev) => {
                    const row = timelineRow(ev, leases, snapshot, withinTask);
                    return (
                      <div className="tl-subrow" key={ev.seq}>
                        <span>{row.typeChip ?? row.title}</span>
                        <span className="tl-time">{formatHm(ev.created_at)}</span>
                      </div>
                    );
                  })
                : null}
              {artifacts && finishedIdx >= start && finishedIdx < cursor
                ? artifacts.map((a) => (
                    <div className="commit-row" key={a.id}>
                      <GitCommitHorizontal size={16} style={{ color: "var(--muted)" }} />
                      <span className="ref">{artifactRefLabel(a.kind, a.ref)}</span>
                      <span
                        style={{
                          minWidth: 0,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {artifactTitle(a)}
                      </span>
                    </div>
                  ))
                : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/** タスク詳細の読み込み中の形 (Loading.dc.html) */
function TaskSkeleton() {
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

/** 実行先詳細の読み込み中の形 (Loading.dc.html) */
function ResourceSkeleton() {
  return (
    <div className="page-wrap" aria-busy="true" aria-label="読み込み中">
      <div className="page-inner">
        <div className="exec-card" aria-hidden="true">
          <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
            <div className="sk" style={{ width: 44, height: 44, borderRadius: 14 }} />
            <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 8 }}>
              <div className="sk" style={{ width: 140, height: 16 }} />
              <div className="sk" style={{ width: 200, height: 12 }} />
            </div>
            <div className="sk" style={{ width: 70, height: 24, borderRadius: 999 }} />
          </div>
          <div className="sk" style={{ width: "100%", height: 6, borderRadius: 999 }} />
          <div className="sk" style={{ width: "100%", height: 44, borderRadius: 14 }} />
        </div>
        <div className="section-card bordered" aria-hidden="true">
          <div className="sk" style={{ width: 60, height: 12 }} />
          <div className="sk" style={{ width: "70%", height: 14 }} />
          <div className="sk" style={{ width: "55%", height: 14 }} />
          <div className="sk" style={{ width: "66%", height: 14 }} />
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
    ? ((snapshot.executors ?? []).find((e) => e.id === primaryLease.executor_id) ?? null)
    : null;
  const museUrl =
    activeLease && owner?.kind === "muse" ? activeLease.external_ref?.task_url : undefined;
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
                        {owner.ssh_host ? `${owner.ssh_host} から操作 · ` : ""}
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
                      taskId={task.id}
                      canStop={canInterruptLease(activeLease, snapshot.executors)}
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

function kindLabel(kind: string): string {
  if (kind === "claude-local") return "Claude（ローカル）";
  if (kind === "claude-cloud") return "Claude（クラウド）";
  if (kind === "claude-api") return "Claude（API）";
  if (kind === "muse") return "Web";
  return kind;
}

function connectionChip(executor: ConsoleExecutorItem) {
  // FIX-61 (追加): enabled が false の実行先は灰の丸で「使わない」
  if (!executor.enabled)
    return (
      <span className="chip chip-gray">
        <span className="dot" />
        使わない
      </span>
    );
  if (executor.agent_connected === null)
    return (
      <span className="chip chip-gray">
        <span className="dot" />
        待機
      </span>
    );
  return executor.agent_connected ? (
    <span className="chip chip-green">
      <span className="dot" />
      接続中
    </span>
  ) : (
    <span className="chip chip-red">
      <span className="dot" />
      切断
    </span>
  );
}

/** リソース画面の「…」から変えられる設定 (使う／使わない・同時に動かせる数)。
 * 優先の順 (上から N 番目・上げる／下げる) も付く */
interface SettingsControls {
  onToggle: () => void;
  onStep: (dir: -1 | 1) => void;
  order?: {
    /** 使うものの中での位置 (1 始まり)。使わないものは null */
    position: number | null;
    canUp: boolean;
    canDown: boolean;
    onMove: (dir: -1 | 1) => void;
  };
}

const SETTINGS_MAX_CONCURRENCY = 99;

function SettingsMenu({
  name,
  enabled,
  max,
  controls,
  hideUnlimitedCount,
}: {
  name: string;
  enabled: boolean;
  max: number | null;
  controls: SettingsControls;
  /** 詳細画面では上限なしのとき数を出す項目自体を置かない (ResourceDetail.dc.html) */
  hideUnlimitedCount?: boolean;
}) {
  const [open, setOpen] = React.useState(false);
  const [anchor, setAnchor] = React.useState<{ top: number; left: number } | null>(null);
  const dis = !enabled;
  React.useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  return (
    <span className="exec-mwrap">
      <button
        type="button"
        className="exec-more"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${name} の設定`}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setAnchor({ top: r.bottom + 6, left: Math.max(8, r.right - 300) });
          setOpen((v) => !v);
        }}
      >
        <MoreHorizontal size={18} />
      </button>
      {open
        ? createPortal(
            <>
              <button
                type="button"
                className="exec-scrim"
                tabIndex={-1}
                aria-label="閉じる"
                onClick={() => setOpen(false)}
              />
              <div
                className="exec-menu"
                role="menu"
                aria-label={`${name} の設定`}
                style={{ top: anchor?.top, left: anchor?.left }}
              >
                <div className="exec-grab" />
                <div className="exec-menu-head">{name}</div>
                <div className="exec-mrw">
                  <span className="exec-ml">使う</span>
                  <button
                    type="button"
                    className="exec-sw"
                    role="switch"
                    aria-checked={enabled}
                    aria-label={`${name} を使う`}
                    onClick={controls.onToggle}
                  >
                    <span className="exec-track">
                      <span className="exec-knob" />
                    </span>
                  </button>
                </div>
                {controls.order ? (
                  <div className={dis ? "exec-mrw exec-mdis" : "exec-mrw"}>
                    <span className="exec-ml">
                      優先の順
                      <span className="exec-ms">
                        {controls.order.position === null
                          ? "使わない"
                          : `上から ${controls.order.position} 番目`}
                      </span>
                    </span>
                    <span className="exec-step">
                      <button
                        type="button"
                        className="exec-rb"
                        aria-label="優先を上げる"
                        disabled={dis || !controls.order.canUp}
                        onClick={() => controls.order?.onMove(-1)}
                      >
                        <ChevronUp size={18} />
                      </button>
                      <button
                        type="button"
                        className="exec-rb"
                        aria-label="優先を下げる"
                        disabled={dis || !controls.order.canDown}
                        onClick={() => controls.order?.onMove(1)}
                      >
                        <ChevronDown size={18} />
                      </button>
                    </span>
                  </div>
                ) : null}
                {hideUnlimitedCount && max === null ? null : (
                  <div className={dis ? "exec-mrw exec-mdis" : "exec-mrw"}>
                    <span className="exec-ml">
                      同時に動かせる数
                      <span className="exec-ms">{max === null ? "上限なし" : max}</span>
                    </span>
                    <span className="exec-step">
                      <button
                        type="button"
                        className="exec-rb"
                        aria-label="減らす"
                        disabled={dis || max === null || max <= 1}
                        onClick={() => controls.onStep(-1)}
                      >
                        <Minus size={18} />
                      </button>
                      <button
                        type="button"
                        className="exec-rb"
                        aria-label="増やす"
                        disabled={dis || max === null || max >= SETTINGS_MAX_CONCURRENCY}
                        onClick={() => controls.onStep(1)}
                      >
                        <Plus size={18} />
                      </button>
                    </span>
                  </div>
                )}
              </div>
            </>,
            document.body,
          )
        : null}
    </span>
  );
}

type SettingsItem = {
  id: string;
  name: string;
  enabled: boolean;
  max_concurrency: number | null;
  sort_order: number;
};

/** 優先の順 (sort_order、同点は id) に並べる */
function inPriorityOrder<T extends { id: string; sort_order: number }>(items: T[]): T[] {
  return [...items].sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
}

/** エージェントと台の使う／使わない・同時に動かせる数・優先の順の変更。
 * すぐ画面に出し、保存できなければ戻す。並びは sort_order の順。
 * reorderUrl を渡すと優先の順の行を出す。
 * excludeFromOrder のもの (Conductor) は位置の数え方と隣の選び方から外すが、
 * 保存する並び全体にはそのまま入れる */
function useSettingsControls<T extends SettingsItem>(
  items: T[],
  urlFor: (id: string) => string,
  order?: { reorderUrl: string; excludeFromOrder?: (item: T) => boolean },
) {
  type Patch = { enabled?: boolean; max_concurrency?: number | null };
  const [overrides, setOverrides] = React.useState<Record<string, Patch>>({});
  const [localIds, setLocalIds] = React.useState<string[] | null>(null);
  const serverIds = inPriorityOrder(items).map((e) => e.id);
  const orderedIds =
    localIds !== null &&
    localIds.length === serverIds.length &&
    localIds.every((id) => serverIds.includes(id))
      ? localIds
      : serverIds;
  const byId = new Map(items.map((e) => [e.id, e] as const));
  const view = orderedIds.flatMap((id) => {
    const found = byId.get(id);
    return found ? [{ ...found, ...overrides[id] }] : [];
  });
  const viewRef = React.useRef(view);
  viewRef.current = view;
  const orderRef = React.useRef(orderedIds);
  orderRef.current = orderedIds;
  // Hub の値が追いついたら手元の上書きは外す
  React.useEffect(() => {
    setOverrides((cur) => {
      let changed = false;
      const next: Record<string, Patch> = {};
      for (const [id, patch] of Object.entries(cur)) {
        const server = items.find((e) => e.id === id);
        const stale =
          !server ||
          ((patch.enabled === undefined || patch.enabled === server.enabled) &&
            (patch.max_concurrency === undefined ||
              patch.max_concurrency === server.max_concurrency));
        if (stale) changed = true;
        else next[id] = patch;
      }
      return changed ? next : cur;
    });
    const ids = inPriorityOrder(items).map((e) => e.id);
    setLocalIds((cur) =>
      cur !== null && cur.length === ids.length && cur.every((id, i) => id === ids[i]) ? null : cur,
    );
  }, [items]);
  const changeSettings = async (id: string, patch: Patch, message: string | null) => {
    const current = viewRef.current.find((e) => e.id === id);
    if (!current) return;
    const prev: Patch = {};
    if (patch.enabled !== undefined) prev.enabled = current.enabled;
    if (patch.max_concurrency !== undefined) prev.max_concurrency = current.max_concurrency;
    setOverrides((cur) => ({ ...cur, [id]: { ...cur[id], ...patch } }));
    let ok = false;
    try {
      const res = await apiFetch(urlFor(id), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          enabled: patch.enabled !== undefined ? patch.enabled : current.enabled,
          max_concurrency:
            patch.max_concurrency !== undefined ? patch.max_concurrency : current.max_concurrency,
        }),
      });
      if (res.ok) {
        const out = (await res.json().catch(() => null)) as { ok?: boolean } | null;
        ok = out?.ok !== false;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      setOverrides((cur) => ({ ...cur, [id]: { ...cur[id], ...prev } }));
      showToast("変えられませんでした");
      return;
    }
    if (message) showUndoToast(message, () => void changeSettings(id, prev, null));
  };
  const applyOrder = async (next: string[], message: string | null) => {
    if (!order) return;
    const prev = orderRef.current;
    setLocalIds(next);
    let ok = false;
    try {
      const res = await apiFetch(order.reorderUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids: next }),
      });
      if (res.ok) {
        const out = (await res.json().catch(() => null)) as { ok?: boolean } | null;
        ok = out?.ok !== false;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      setLocalIds(prev);
      showToast("優先の順を保存できませんでした");
      return;
    }
    if (message) showUndoToast(message, () => void applyOrder(prev, null));
  };
  const orderedIdsFor = () =>
    viewRef.current
      .filter((e) => e.enabled && !(order?.excludeFromOrder?.(e as T) ?? false))
      .map((e) => e.id);
  const controlsFor = (item: T): SettingsControls => ({
    ...(order
      ? {
          order: (() => {
            const ids = orderedIdsFor();
            const idx = ids.indexOf(item.id);
            return {
              position: idx >= 0 ? idx + 1 : null,
              canUp: idx > 0,
              canDown: idx >= 0 && idx < ids.length - 1,
              onMove: (dir: -1 | 1) => {
                const curIds = orderedIdsFor();
                const curIdx = curIds.indexOf(item.id);
                const neighbor = curIds[curIdx + dir];
                if (curIdx < 0 || neighbor === undefined) return;
                const next = [...orderRef.current];
                const a = next.indexOf(item.id);
                const b = next.indexOf(neighbor);
                next[a] = neighbor;
                next[b] = item.id;
                void applyOrder(next, `${item.name} を上から ${curIdx + dir + 1} 番目にしました`);
              },
            };
          })(),
        }
      : {}),
    onToggle: () =>
      void changeSettings(
        item.id,
        { enabled: !item.enabled },
        `${item.name} を${item.enabled ? "使わない" : "使う"}にしました`,
      ),
    onStep: (dir) => {
      const cur = item.max_concurrency;
      if (cur === null) return;
      const to = Math.min(SETTINGS_MAX_CONCURRENCY, Math.max(1, cur + dir));
      if (to === cur) return;
      void changeSettings(
        item.id,
        { max_concurrency: to },
        `${item.name} の同時に動かせる数を ${to} にしました`,
      );
    },
  });
  return { view, controlsFor };
}

/** 実行先のカード (ExecutorDetailView で使う) */
function ExecutorCard({
  snapshot,
  executor,
  leases,
  now,
}: {
  snapshot: ConsoleSnapshot;
  executor: ConsoleExecutorItem;
  leases: ConsoleLeaseItem[];
  now: Date;
}) {
  const desc =
    typeof executor.config?.description === "string" ? executor.config.description : null;
  const sub = [
    desc ?? (executor.ssh_host ? `${executor.ssh_host} から操作` : null),
    kindLabel(executor.kind),
  ]
    .filter((p) => p !== null)
    .join(" · ");
  const used = executor.active;
  const max = executor.max_concurrency;
  const pct = max !== null && max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;
  return (
    <CtxTarget
      label="実行先のメニュー"
      excerpt={executor.name}
      items={executorMenuItems(snapshot, executor)}
    >
      <article className={executor.enabled ? "exec-card" : "exec-card exec-dim"}>
        <div className="exec-top">
          <AgentAvatar
            kind={executor.kind}
            name={executor.name}
            className="exec-avatar"
            size={22}
          />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="exec-name">{executor.name}</div>
            <div className="exec-sub">{sub}</div>
          </div>
          {connectionChip(executor)}
        </div>
        <div className="exec-meter" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div className="meter-row">
            <span>同時に動かせる数</span>
            <span className="meter-value">
              {used} / {max === null ? "上限なし" : max}
            </span>
          </div>
          <div className="meter" aria-hidden="true">
            <div className="meter-fill" style={{ width: `${pct}%` }} />
          </div>
        </div>
        {leases.length === 0 ? (
          <div className="exec-empty exec-empty-dimmable">
            <Moon size={16} />
            作業はありません
          </div>
        ) : (
          leases.map((lease) => {
            const task = snapshot.tasks.find((t) => t.id === lease.task_id);
            const project = (snapshot.projects ?? []).find((p) => p.id === lease.project_id);
            return (
              <a
                key={lease.id}
                className="exec-task"
                href={
                  lease.task_id ? routeHash({ kind: "task", taskId: lease.task_id }) : "#/resources"
                }
              >
                <span className="exec-task-icon">
                  <LoaderCircle size={14} className="spin" />
                </span>
                <span className="exec-task-main">
                  <span className="exec-task-title">{task?.title ?? lease.task_id}</span>
                  <span className="exec-task-sub">
                    {project ? projectDisplayName(project) : (lease.project_id ?? "")} ·{" "}
                    {relativeText(lease.acquired_at, now)}
                    から
                  </span>
                  <LeaseActivity lease={lease} now={now} />
                </span>
                <ChevronRight size={16} style={{ color: "var(--muted)" }} />
              </a>
            );
          })
        )}
      </article>
    </CtxTarget>
  );
}

function agentSub(agent: ConsoleAgentItem, hosts: ConsoleHostItem[]): string {
  const send = agent.abilities.includes("send:midway")
    ? "作業中も指示を受け取る"
    : "作業中は指示を送れない";
  switch (agent.kind) {
    case "conductor":
      return ["配る・見る", agent.abilities.includes("see:image") ? "画像を見る" : null]
        .filter((p) => p !== null)
        .join(" · ");
    case "claude":
      return `台の上で claude を起こす · ${send}`;
    case "claude-api":
      return `台の上で claude -p を起こす · ${send}`;
    case "muse": {
      const control = hosts.find((h) => h.id === agent.config?.control_host);
      const where = control ? `${control.name} のブラウザから操作` : "ブラウザから操作";
      return `${where} · 動画は見られない`;
    }
    default: {
      const cli = typeof agent.config?.cli_path === "string" ? agent.config.cli_path : null;
      const command = cli ? (cli.split("/").pop() ?? agent.name) : agent.name;
      return `台の上で ${command} を起こす · ${send}`;
    }
  }
}

function hostSub(host: ConsoleHostItem, conductorHostId: string | null): string {
  const labels = host.labels ?? [];
  const parts: string[] = [];
  if (labels.includes("os:macos")) parts.push("macOS");
  else if (labels.includes("os:windows"))
    parts.push(labels.includes("os:linux") ? "Windows（WSL）" : "Windows");
  else if (labels.includes("os:linux")) parts.push("Linux");
  for (const [label, name] of [
    ["tool:unity", "Unity"],
    ["tool:xcode", "Xcode"],
    ["tool:unreal", "Unreal"],
  ] as const) {
    if (labels.includes(label)) parts.push(name);
  }
  const desc = typeof host.config?.description === "string" ? host.config.description : null;
  if (desc) parts.push(desc);
  else if (host.id === conductorHostId) parts.push("Conductor");
  if (host.start === "container") parts.push("作業ごとに作る入れ物");
  return parts.reduce(
    (out, part) => (out === "" ? part : `${out}${out.endsWith("）") ? "· " : " · "}${part}`),
    "",
  );
}

function poolStatusChip(pool: ConsoleSnapshot["pools"][number], now: Date) {
  const paused = pool.paused_until !== null && new Date(pool.paused_until) > now;
  if (paused)
    return (
      <span className="chip chip-amber">
        <span className="dot" />
        一時停止中
      </span>
    );
  if (pool.usage?.level === "stop")
    return (
      <span className="chip chip-red">
        <span className="dot" />
        上限の手前
      </span>
    );
  if (pool.usage?.level === "save")
    return (
      <span className="chip chip-amber">
        <span className="dot" />
        節約中
      </span>
    );
  return (
    <span className="chip chip-green">
      <span className="dot" />
      利用できます
    </span>
  );
}

function isConductorLeaseOf(snapshot: ConsoleSnapshot, lease: ConsoleLeaseItem): boolean {
  if (lease.agent_id) {
    return (snapshot.agents ?? []).find((a) => a.id === lease.agent_id)?.kind === "conductor";
  }
  const executor = (snapshot.executors ?? []).find((e) => e.id === lease.executor_id);
  return executor?.kind === "conductor";
}

/** 作業中の数。Conductor の lease は台で何も起こさないので数えない (agents-hosts.md) */
function workingLeaseCount(snapshot: ConsoleSnapshot): number {
  return snapshot.leases.filter((l) => l.status === "active" && !isConductorLeaseOf(snapshot, l))
    .length;
}

/** サイドバーの台のチップの色と文 (Resources.dc.html)。接続中は緑、切断は赤、それ以外は灰 */
function hostStateOf(host: ConsoleHostItem): { label: string; color: string } {
  if (!host.enabled) return { label: "使わない", color: "var(--faint)" };
  if (host.connected === true) return { label: "接続中", color: "var(--green)" };
  if (host.connected === false) return { label: "切断", color: "var(--red)" };
  return { label: "待機", color: "var(--faint)" };
}

function ResourcesView({ snapshot, now }: { snapshot: ConsoleSnapshot; now: Date }) {
  const agentControls = useSettingsControls(
    snapshot.agents ?? [],
    (id) => `/api/agents/${encodeURIComponent(id)}/settings`,
    { reorderUrl: "/api/agents/reorder", excludeFromOrder: (a) => a.kind === "conductor" },
  );
  const hostControls = useSettingsControls(
    snapshot.hosts ?? [],
    (id) => `/api/hosts/${encodeURIComponent(id)}/settings`,
    { reorderUrl: "/api/hosts/reorder" },
  );
  const agents = agentControls.view;
  const hosts = hostControls.view;
  const pools = snapshot.pools ?? [];
  const agentById = new Map(agents.map((a) => [a.id, a] as const));
  const hostById = new Map(hosts.map((h) => [h.id, h] as const));
  const isConductorLease = (lease: ConsoleLeaseItem): boolean =>
    isConductorLeaseOf(snapshot, lease);
  const activeLeases = snapshot.leases.filter((l) => l.status === "active");
  const connected = hosts.filter((h) => h.enabled && h.connected === true).length;
  const working = workingLeaseCount(snapshot);
  const conductorAgent = agents.find((a) => a.kind === "conductor");
  const conductorHostId =
    conductorAgent?.fit_host_ids[0] ??
    (typeof conductorAgent?.config?.relay_host === "string"
      ? conductorAgent.config.relay_host
      : null);
  const conductorRunning =
    snapshot.conductor !== null &&
    snapshot.conductor !== undefined &&
    !snapshot.conductor.stopped_by_human_at &&
    !isConductorStale(snapshot.conductor, now);

  // 枠の並びは、その枠のエージェントの並び順で決める。エージェントの無い枠は後ろ
  const poolOrder = (pool: ConsoleSnapshot["pools"][number]): number => {
    const orders = agents.filter((a) => a.pool_id === pool.id).map((a) => a.sort_order);
    return orders.length > 0 ? Math.min(...orders) : Number.POSITIVE_INFINITY;
  };
  const shownPools = [...pools].sort(
    (a, b) => poolOrder(a) - poolOrder(b) || a.id.localeCompare(b.id),
  );
  const poolLessAgents = agents.filter(
    (a) => a.pool_id === null || !pools.some((p) => p.id === a.pool_id),
  );

  const agentRow = (agent: ConsoleAgentItem) => {
    const workingHostIds = new Set(
      activeLeases
        .filter((l) => l.agent_id === agent.id && l.host_id)
        .map((l) => l.host_id as string),
    );
    if (agent.kind === "conductor" && conductorRunning && conductorHostId)
      workingHostIds.add(conductorHostId);
    return (
      <div
        key={agent.id}
        className={agent.enabled ? "res-agent" : "res-agent res-dim"}
        data-agent={agent.id}
      >
        <AgentAvatar kind={agent.kind} name={agent.name} className="res-avatar" size={20} />
        <div className="res-agent-main">
          <div className="res-name">
            <a href={routeHash({ kind: "agent", agentId: agent.id })}>{agent.name}</a>
          </div>
          <div className="res-sub">{agentSub(agent, hosts)}</div>
          {agent.fit_host_ids.length > 0 ? (
            <div className="res-host-tags">
              {agent.fit_host_ids.map((hostId) => {
                const host = hostById.get(hostId);
                const on = workingHostIds.has(hostId);
                return (
                  <a
                    key={hostId}
                    className={on ? "res-host-tag is-on" : "res-host-tag"}
                    href={routeHash({ kind: "host", hostId })}
                    title={on ? `${host?.name ?? hostId}で作業中` : (host?.name ?? hostId)}
                  >
                    {host?.name ?? hostId}
                  </a>
                );
              })}
            </div>
          ) : null}
        </div>
        <div className="res-side">
          {agent.kind === "conductor" ? (
            conductorRunning ? (
              <span className="chip chip-green">
                <span className="dot" />
                動作中
              </span>
            ) : snapshot.conductor?.stopped_by_human_at ? (
              <span className="chip chip-gray">
                <span className="dot" />
                終了中
              </span>
            ) : (
              <span className="chip chip-amber">
                <span className="dot" />
                止まっている
              </span>
            )
          ) : (
            <>
              {!agent.enabled ? (
                <span className="chip chip-gray">
                  <span className="dot" />
                  使わない
                </span>
              ) : (
                <span className="res-count">
                  {agent.active === 0 && agent.max_concurrency === null
                    ? "作業はありません"
                    : `${agent.active} / ${agent.max_concurrency === null ? "上限なし" : agent.max_concurrency}`}
                </span>
              )}
              <SettingsMenu
                name={agent.name}
                enabled={agent.enabled}
                max={agent.max_concurrency}
                controls={agentControls.controlsFor(agent)}
              />
            </>
          )}
        </div>
      </div>
    );
  };

  const hostCard = (host: ConsoleHostItem) => {
    const leases = activeLeases.filter((l) => l.host_id === host.id && !isConductorLease(l));
    const menuItems: CtxMenuItem[] = [
      {
        label: "詳細を開く",
        icon: <Eye size={18} />,
        onSelect: () => {
          window.location.hash = routeHash({ kind: "host", hostId: host.id });
        },
      },
    ];
    menuItems.push({
      label: "名前をコピー",
      icon: <Copy size={18} />,
      onSelect: () => copyWithToast(host.name),
    });
    const activeTask = leases.find((l) => l.task_id);
    if (activeTask?.task_id) {
      menuItems.push({
        label: "作業中のタスクを開く",
        icon: <ArrowRight size={18} />,
        onSelect: () => {
          window.location.hash = routeHash({
            kind: "task",
            taskId: activeTask.task_id as string,
          });
        },
      });
    }
    const max = host.max_concurrency;
    const pct = max !== null && max > 0 ? Math.min(100, Math.round((host.active / max) * 100)) : 0;
    return (
      <CtxTarget key={host.id} label="台のメニュー" excerpt={host.name} items={menuItems}>
        <article className={host.enabled ? "res-host" : "res-host res-dim"} data-host={host.id}>
          <div className="res-host-top">
            <span className="res-avatar res-av-k" aria-hidden="true">
              {host.start === "container" ? <Cloud size={20} /> : <Laptop size={20} />}
            </span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="res-name">
                <a href={routeHash({ kind: "host", hostId: host.id })}>{host.name}</a>
              </div>
              <div className="res-sub">{hostSub(host, conductorHostId)}</div>
            </div>
            {!host.enabled ? (
              <span className="chip chip-gray">
                <span className="dot" />
                使わない
              </span>
            ) : host.connected === true ? (
              <span className="chip chip-green">
                <span className="dot" />
                接続中
              </span>
            ) : host.connected === false ? (
              <span className="chip chip-red">
                <span className="dot" />
                切断
              </span>
            ) : null}
            <SettingsMenu
              name={host.name}
              enabled={host.enabled}
              max={host.max_concurrency}
              controls={hostControls.controlsFor(host)}
            />
          </div>
          {max !== null ? (
            <div className="res-host-meter">
              <div className="meter-row">
                <span>同時に動かせる数</span>
                <span className="meter-value">
                  {host.active} / {max}
                </span>
              </div>
              <div className="meter" aria-hidden="true">
                <div className="meter-fill" style={{ width: `${pct}%` }} />
              </div>
            </div>
          ) : null}
          {leases.length === 0 ? (
            <div className="res-empty">
              <Moon size={16} />
              作業はありません
            </div>
          ) : (
            leases.map((lease) => {
              const task = snapshot.tasks.find((t) => t.id === lease.task_id);
              const project = (snapshot.projects ?? []).find((p) => p.id === lease.project_id);
              const agent = lease.agent_id ? agentById.get(lease.agent_id) : undefined;
              const activity = [
                lease.activity_text,
                lease.last_activity_at
                  ? `最後の動き ${relativeText(lease.last_activity_at, now)}`
                  : null,
              ]
                .filter((p) => p !== null)
                .join(" · ");
              return (
                <a
                  key={lease.id}
                  className="res-work"
                  href={
                    lease.task_id
                      ? routeHash({ kind: "task", taskId: lease.task_id })
                      : "#/resources"
                  }
                >
                  {agent ? (
                    <AgentAvatar
                      kind={agent.kind}
                      name={agent.name}
                      className="res-avatar res-avatar-s"
                      size={13}
                    />
                  ) : (
                    <AgentAvatar
                      kind={
                        (snapshot.executors ?? []).find((e) => e.id === lease.executor_id)?.kind ??
                        ""
                      }
                      name={
                        (snapshot.executors ?? []).find((e) => e.id === lease.executor_id)?.name ??
                        "?"
                      }
                      className="res-avatar res-avatar-s"
                      size={13}
                    />
                  )}
                  <span className="res-work-main">
                    <span className="res-work-title">{task?.title ?? lease.task_id}</span>
                    <span className="res-work-sub">
                      {[
                        agent?.name,
                        project ? projectDisplayName(project) : lease.project_id,
                        `${relativeText(lease.acquired_at, now)}から`,
                      ]
                        .filter((p) => p)
                        .join(" · ")}
                    </span>
                    {activity ? (
                      <span className="res-work-sub" data-lease-activity={lease.id}>
                        {activity}
                      </span>
                    ) : null}
                  </span>
                </a>
              );
            })
          )}
        </article>
      </CtxTarget>
    );
  };

  return (
    <div className="page-wrap">
      <div className="page-inner res-inner">
        <header className="res-head">
          <h1 className="res-title">リソース</h1>
          {connected > 0 ? (
            <span className="chip chip-lg chip-green">
              <span className="dot" />
              {connected} 台が接続中
            </span>
          ) : null}
          {working > 0 ? (
            <span className="chip chip-lg chip-blue">
              <span className="dot" />
              {working} 件が作業中
            </span>
          ) : null}
        </header>
        {agents.length === 0 && hosts.length === 0 && pools.length === 0 ? (
          <div className="empty-state">
            <Inbox size={24} />
            <span>エージェントと台はありません</span>
          </div>
        ) : (
          <>
            {agents.length > 0 || pools.length > 0 ? (
              <>
                <div className="res-label">
                  エージェント <span>{agents.length}</span>
                </div>
                {shownPools.map((pool) => {
                  const members = agents.filter((a) => a.pool_id === pool.id);
                  const paused =
                    pool.paused_until !== null && new Date(pool.paused_until) > now
                      ? pool.paused_until
                      : null;
                  return (
                    <section
                      key={pool.id}
                      className="res-pool"
                      aria-label={pool.description || pool.id}
                    >
                      <div className="res-pool-head">
                        <span className="res-pool-name">{pool.description || pool.id}</span>
                        {poolStatusChip(pool, now)}
                      </div>
                      {pool.usage && pool.usage.windows.length > 0 ? (
                        <PoolUsageMeters usage={pool.usage} paused={paused} now={now} />
                      ) : null}
                      {members.map(agentRow)}
                    </section>
                  );
                })}
                {poolLessAgents.length > 0 ? (
                  <section className="res-pool" aria-label="エージェント">
                    {poolLessAgents.map(agentRow)}
                  </section>
                ) : null}
              </>
            ) : null}
            {hosts.length > 0 ? (
              <>
                <div className="res-label">
                  台 <span>{hosts.length}</span>
                </div>
                <div className="res-host-grid">{hosts.map(hostCard)}</div>
              </>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

/** 契約枠の使用量 (Resources.dc.html の値)。窓ごとに割合の帯と、戻る時刻か残量を出す */
function PoolUsageMeters({
  usage,
  paused,
  now,
}: { usage: PoolUsage; paused: string | null; now: Date }) {
  const labelOf = (kind: string): string =>
    kind === "five_hour"
      ? "5 時間"
      : kind === "seven_day"
        ? "7 日"
        : kind === "extra_tokens"
          ? "追加の枠"
          : usageWindowLabel(kind);
  const resetText = (resetsAt: string | null): string | null => {
    if (!resetsAt) return null;
    const t = Date.parse(resetsAt);
    if (!Number.isFinite(t)) return null;
    // 24時間以内に戻る窓は時刻、それより先は日付で出す
    const when =
      t - now.getTime() < 24 * 60 * 60_000
        ? new Intl.DateTimeFormat("ja-JP", {
            timeZone: "Asia/Tokyo",
            hour: "numeric",
            minute: "2-digit",
            hourCycle: "h23",
          }).format(new Date(t))
        : new Intl.DateTimeFormat("ja-JP", {
            timeZone: "Asia/Tokyo",
            month: "numeric",
            day: "numeric",
          }).format(new Date(t));
    return `${when} に戻る`;
  };
  return (
    <>
      <div className="res-meters" title={`${formatHm(usage.measured_at)} 時点`}>
        {usage.windows.map((w) => {
          const pct = usagePercentOf(w);
          const label = labelOf(w.kind);
          const note = w.remaining ?? resetText(w.resets_at);
          return (
            <div key={w.kind} className="res-meter" data-tone={windowLevelOf(w)}>
              <div className="res-meter-row">
                <span>{label}</span>
                <b>{Math.round(pct)}%</b>
              </div>
              <div
                className="pool-usage-bar"
                role="meter"
                aria-label={`${label}の使用率`}
                aria-valuenow={Math.round(pct)}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <span style={{ width: `${pct}%` }} />
              </div>
              <span className="res-meter-note">{note ?? "\u00a0"}</span>
            </div>
          );
        })}
      </div>
      {paused ? (
        <div className="res-pool-note">
          {formatJst(paused)} まで新しい Claude の作業を止めています
        </div>
      ) : null}
    </>
  );
}

/**
 * サイドバーの下に出す Claude の使用量 (Main.dc.html の手本)。
 * 値はリソース画面の PoolUsageMeters と同じ pool.usage から、同じ純粋関数で読む。
 * 上が 5時間、下が 1週間。帯と % は使った分で、色は窓ごとの水準 (windowLevelOf) で決める
 */
function SidebarClaudeUsage({ snapshot, now }: { snapshot: ConsoleSnapshot; now: Date }) {
  const usage = claudePoolUsageOf(snapshot.pools ?? []);
  if (!usage) return null;
  const windows = sidebarUsageWindows(usage);
  if (windows.length === 0) return null;
  const rows = windows.map((w) => {
    const used = usagePercentOf(w);
    const pct = Math.round(used);
    const label = usageWindowLabel(w.kind);
    const compact = resetsInCompact(w.resets_at, now);
    return { w, used, pct, label, compact, tone: windowLevelOf(w) };
  });
  const ariaLabel = `Claude の使用量（${rows
    .map((r) => `${r.label} ${r.pct}%${r.compact ? `・${r.compact} 後に戻る` : ""}`)
    .join("、")}）`;
  return (
    <a
      className="sidebar-claude-usage"
      href="#/resources"
      aria-label={ariaLabel}
      data-sidebar-claude-usage
    >
      {rows.map((r) => (
        <span
          key={r.w.kind}
          className="sidebar-claude-row"
          data-tone={r.tone}
          title={
            r.compact
              ? `${r.label}の使用量 ${r.pct}%・${r.compact}後に戻る`
              : `${r.label}の使用量 ${r.pct}%`
          }
        >
          <span
            className="pool-usage-bar"
            role="meter"
            aria-label={`${r.label}の使用量`}
            aria-valuenow={r.pct}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <span style={{ width: `${r.used}%` }} />
          </span>
          <span className="sidebar-claude-pct">{r.pct}%</span>
          {r.compact ? <span className="sidebar-claude-reset">{r.compact}</span> : null}
        </span>
      ))}
    </a>
  );
}

/** 実行先の詳細。同じカードの下に lease.* と worker.status の経過 (手本) */
export function ExecutorDetailView({
  detail,
  snapshot,
  now,
}: { detail: ConsoleExecutorDetail; snapshot: ConsoleSnapshot; now: Date }) {
  // 経過は新しい順 (Hub が seq DESC で返す並びをそのまま使う)
  const events = filterConsoleEvents(detail.events).filter(
    (ev) => ev.type.startsWith("lease.") || ev.type === "worker.status",
  );
  return (
    <div className="page-wrap">
      <div className="page-inner">
        <ExecutorCard
          snapshot={snapshot}
          executor={detail.executor}
          leases={detail.leases.filter((l) => l.status === "active")}
          now={now}
        />
        <section className="section-card bordered" aria-label="経過">
          <h2 className="section-title">経過</h2>
          {events.length === 0 ? (
            <div className="empty-state">
              <Inbox size={24} />
              <span>経過はまだありません</span>
            </div>
          ) : (
            <TimelineList events={events} leases={detail.leases} snapshot={snapshot} />
          )}
        </section>
      </div>
    </div>
  );
}

/**
 * エージェントと台の詳細 (ResourceDetail.dc.html)。
 * 見出し → 枠／ラベル・設定 → 組める相手 (組めない束を含む) → 条件・設定 → 作業中 → 経過。
 */

function agentKindLabel(kind: string): string {
  switch (kind) {
    case "claude":
      return "Claude";
    case "claude-api":
      return "Claude API";
    case "muse":
      return "Muse";
    case "conductor":
      return "Conductor";
    case "antigravity":
      return "Antigravity";
    case "codex":
      return "Codex";
    default:
      return kind;
  }
}

/** 点なしの灰チップ (種類・起こし方) */
function RdPlainChip({ children }: { children: React.ReactNode }) {
  return <span className="chip chip-plain">{children}</span>;
}

function RdSection({
  title,
  right,
  children,
}: { title: string; right?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="rd-card" aria-label={title}>
      <div className="rd-card-head">
        <h2 className="rd-card-title">{title}</h2>
        {right}
      </div>
      {children}
    </section>
  );
}

function RdEmpty({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="rd-empty">
      {icon}
      {children}
    </div>
  );
}

/** 等幅のチップの並び (足りないもの・ラベル・条件) */
function RdMonoChips({ items }: { items: string[] }) {
  return (
    <span className="rd-mono-chips">
      {items.map((item) => (
        <span key={item} className="rd-mono-chip">
          {item}
        </span>
      ))}
    </span>
  );
}

/** キーと値の行 (ラベル・条件・設定) */
function RdKvRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="rd-kv">
      <span className="rd-kv-key">{label}</span>
      <span className="rd-kv-val">{children}</span>
    </div>
  );
}

/** 組めないものの束。開くと相手の名前と足りないものを出す */
function RdUnfitBundle({ label, children }: { label: string; children: React.ReactNode }) {
  const [open, setOpen] = React.useState(false);
  return (
    <div className="rd-bundle">
      <button
        type="button"
        className="rd-bundle-btn"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <EyeOff size={16} />
        <span className="rd-bundle-label">{label}</span>
        <ChevronDown size={16} className={open ? "rd-chev rd-chev-open" : "rd-chev"} />
      </button>
      {open ? <div className="rd-bundle-rows">{children}</div> : null}
    </div>
  );
}

function RdProjectChip({ snapshot, projectId }: { snapshot: ConsoleSnapshot; projectId: string }) {
  const project = (snapshot.projects ?? []).find((p) => p.id === projectId);
  return (
    <span className="rd-pchip">
      <ProjectMark project={project} seed={projectId} />
      {project ? projectDisplayName(project) : projectId}
    </span>
  );
}

function leaseTaskTitle(snapshot: ConsoleSnapshot, lease: ConsoleLeaseItem): string {
  const task = snapshot.tasks.find((t) => t.id === lease.task_id);
  return task?.title ?? lease.activity_text ?? "作業";
}

/** 作業中の状態チップ。手本の文言 (あなた待ち) で出す */
function RdWorkerChip({ lease }: { lease: ConsoleLeaseItem }) {
  const state = lease.latest_worker_status;
  if (state === "needs_input")
    return (
      <span className="chip chip-amber">
        <span className="dot" />
        あなた待ち
      </span>
    );
  if (state === "failed")
    return (
      <span className="chip chip-red">
        <span className="dot" />
        失敗
      </span>
    );
  if (state === "finished")
    return (
      <span className="chip chip-green">
        <span className="dot" />
        完了
      </span>
    );
  if (state === "usage_limited")
    return (
      <span className="chip chip-amber">
        <span className="dot" />
        使用量の上限
      </span>
    );
  return (
    <span className="chip chip-blue">
      <span className="dot" />
      作業中
    </span>
  );
}

/** 作業中の一覧。Conductor は最後、あなた待ちを先に、あとは始めた順 */
function RdWorkList({
  snapshot,
  leases,
  now,
  side,
}: {
  snapshot: ConsoleSnapshot;
  leases: ConsoleLeaseItem[];
  now: Date;
  /** agent は台名、host はエージェントのアバターを出す */
  side: "agent" | "host";
}) {
  const sorted = [...leases].sort((a, b) => {
    const ca = isConductorLeaseOf(snapshot, a) ? 1 : 0;
    const cb = isConductorLeaseOf(snapshot, b) ? 1 : 0;
    if (ca !== cb) return ca - cb;
    const wa = a.latest_worker_status === "needs_input" ? 0 : 1;
    const wb = b.latest_worker_status === "needs_input" ? 0 : 1;
    if (wa !== wb) return wa - wb;
    return a.acquired_at.localeCompare(b.acquired_at);
  });
  return (
    <RdSection title="作業中">
      {sorted.length === 0 ? (
        <RdEmpty icon={<Moon size={16} />}>作業はありません</RdEmpty>
      ) : (
        sorted.map((lease) => {
          const agent = (snapshot.agents ?? []).find((a) => a.id === lease.agent_id);
          const host = (snapshot.hosts ?? []).find((h) => h.id === lease.host_id);
          const title = leaseTaskTitle(snapshot, lease);
          return (
            <div key={lease.id} className="rd-row">
              {side === "host" && agent ? (
                <AgentAvatar
                  kind={agent.kind}
                  name={agent.name}
                  className="res-avatar res-avatar-s"
                  size={13}
                />
              ) : null}
              <span className="rd-row-main">
                {lease.task_id ? (
                  <a
                    className="rd-row-name"
                    href={routeHash({ kind: "task", taskId: lease.task_id })}
                  >
                    {title}
                  </a>
                ) : (
                  <span className="rd-row-name">{title}</span>
                )}
                <RdProjectChip snapshot={snapshot} projectId={lease.project_id} />
                {isConductorLeaseOf(snapshot, lease) ? (
                  <span className="chip chip-gray">Conductor</span>
                ) : null}
              </span>
              {side === "agent" && lease.host_id ? (
                <a
                  className="rd-mono-link"
                  href={routeHash({ kind: "host", hostId: lease.host_id })}
                >
                  {host?.name ?? lease.host_id}
                </a>
              ) : null}
              <RdWorkerChip lease={lease} />
              <span className="rd-row-time">{relativeText(lease.acquired_at, now)}から</span>
            </div>
          );
        })
      )}
    </RdSection>
  );
}

/** 経過の1件の題とアイコン。題はエージェントを主語にする */
function resourceEventLine(
  snapshot: ConsoleSnapshot,
  ev: ConsoleResourceEventItem,
): { title: string; icon: React.ReactNode; tone: string } {
  const agent = (snapshot.agents ?? []).find((a) => a.id === ev.agent_id);
  const executor = (snapshot.executors ?? []).find((e) => e.id === ev.executor_id);
  const name = agent?.name ?? executor?.name ?? "Worker";
  if (ev.type === "worker.status") {
    const state = shownWorkerState(
      typeof ev.payload.state === "string" ? ev.payload.state : "",
      typeof ev.payload.report_status === "string" ? ev.payload.report_status : null,
    );
    switch (state) {
      case "needs_input":
        return {
          title: `${name} があなた待ちになりました`,
          icon: <MessageCircle size={16} />,
          tone: "amber",
        };
      case "finished":
        return {
          title: `${name} が作業を終えました`,
          icon: <Check size={16} />,
          tone: "green",
        };
      case "failed":
        return { title: `${name} が失敗しました`, icon: <X size={16} />, tone: "red" };
      case "usage_limited":
        return {
          title: `${name} が使用量の上限で止まっています`,
          icon: <Gauge size={16} />,
          tone: "amber",
        };
      default:
        return { title: `${name} が作業中です`, icon: <Activity size={16} />, tone: "blue" };
    }
  }
  if (ev.type === "lease.acquired")
    return {
      title: `${name} が作業を始めました`,
      icon: <Play size={16} />,
      tone: agent?.kind === "muse" ? "violet" : "blue",
    };
  if (ev.type === "lease.released") {
    const reason =
      typeof ev.payload.reason === "string" ? leaseReleaseReasonText(ev.payload.reason) : null;
    return {
      title: reason ? `${name} を閉じました（${reason}）` : `${name} を閉じました`,
      icon: <Square size={16} />,
      tone: "gray",
    };
  }
  if (ev.type === "lease.watch")
    return { title: `${name} に見張りが声をかけました`, icon: <Send size={16} />, tone: "gray" };
  return { title: `${name} の出来事`, icon: <Activity size={16} />, tone: "gray" };
}

/** 経過。同じ lease で続く同じ状態は1件にまとめる */
function RdTimeline({
  snapshot,
  events,
  now,
  side,
}: {
  snapshot: ConsoleSnapshot;
  events: ConsoleResourceEventItem[];
  now: Date;
  side: "agent" | "host";
}) {
  const shown: ConsoleResourceEventItem[] = [];
  const lastStateByLease = new Map<string, string>();
  for (const ev of events) {
    if (ev.type === "worker.status" && ev.lease_id) {
      const state = shownWorkerState(
        typeof ev.payload.state === "string" ? ev.payload.state : "",
        typeof ev.payload.report_status === "string" ? ev.payload.report_status : null,
      );
      if (lastStateByLease.get(ev.lease_id) === state) continue;
      lastStateByLease.set(ev.lease_id, state);
    }
    shown.push(ev);
  }
  return (
    <RdSection title="経過">
      {shown.length === 0 ? (
        <RdEmpty icon={<Inbox size={16} />}>経過はまだありません</RdEmpty>
      ) : (
        <div className="rd-timeline">
          {shown.map((ev, i) => {
            const line = resourceEventLine(snapshot, ev);
            const host = (snapshot.hosts ?? []).find((h) => h.id === ev.host_id);
            const desc = [
              ev.task_title ?? snapshot.tasks.find((t) => t.id === ev.task_id)?.title ?? null,
              side === "agent" && host ? host.name : null,
            ]
              .filter((p) => p !== null)
              .join(" · ");
            return (
              <div key={ev.seq} className="rd-tl-row">
                <span className="rd-tl-rail">
                  <span className={`rd-tl-icon rd-tl-${line.tone}`}>{line.icon}</span>
                  {i < shown.length - 1 ? <span className="rd-tl-line" /> : null}
                </span>
                <span className="rd-tl-body">
                  <span className="rd-tl-head">
                    <span className="rd-tl-title">{line.title}</span>
                    <span className="rd-tl-time">{relativeText(ev.created_at, now)}</span>
                  </span>
                  {desc ? <span className="rd-tl-desc">{desc}</span> : null}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </RdSection>
  );
}

/** 組めない相手の足りないもの。Conductor は中継の台そのものが要る */
function missingFor(agent: ConsoleAgentItem, host: ConsoleHostItem): string[] {
  if (agent.kind === "conductor") {
    const fit = agent.fit_host_ids[0];
    return fit ? [`host:${fit}`] : agentMissingLabels(agent, host);
  }
  return agentMissingLabels(agent, host);
}

export function AgentDetailView({
  detail,
  snapshot,
  now,
}: { detail: ConsoleAgentDetail; snapshot: ConsoleSnapshot; now: Date }) {
  const allAgents = snapshot.agents ?? [];
  const controls = useSettingsControls(
    allAgents.some((a) => a.id === detail.agent.id) ? allAgents : [...allAgents, detail.agent],
    (id) => `/api/agents/${encodeURIComponent(id)}/settings`,
    { reorderUrl: "/api/agents/reorder", excludeFromOrder: (a) => a.kind === "conductor" },
  );
  const agent = (controls.view.find((a) => a.id === detail.agent.id) ??
    detail.agent) as ConsoleAgentItem;
  const hosts = inPriorityOrder(snapshot.hosts ?? []);
  const fitHosts = hosts.filter((h) => agent.fit_host_ids.includes(h.id));
  const unfitHosts = hosts.filter((h) => !agent.fit_host_ids.includes(h.id));
  const pool = (snapshot.pools ?? []).find((p) => p.id === agent.pool_id) ?? null;
  const poolWindows = (pool?.usage?.windows ?? []).filter(
    (w) => w.kind === "five_hour" || w.kind === "seven_day",
  );
  const conductorRunning =
    snapshot.conductor !== null &&
    snapshot.conductor !== undefined &&
    !snapshot.conductor.stopped_by_human_at &&
    !isConductorStale(snapshot.conductor, now);
  const controlHostId =
    agent.kind === "muse"
      ? typeof agent.config?.control_host === "string"
        ? agent.config.control_host
        : null
      : agent.kind === "conductor"
        ? (agent.fit_host_ids[0] ?? null)
        : null;
  const controlHost = hosts.find((h) => h.id === controlHostId) ?? null;
  const model =
    typeof agent.config?.model === "string" && agent.config.model
      ? agent.config.model
      : agent.kind === "antigravity" || agent.kind === "codex"
        ? "CLI の既定"
        : "作業の種類で決まる";
  return (
    <div className="page-wrap">
      <div className="page-inner rd-inner">
        <div className="rd-head">
          <AgentAvatar
            kind={agent.kind}
            name={agent.name}
            className="res-avatar res-avatar-lg"
            size={24}
          />
          <div className="rd-head-main">
            <h2 className="rd-head-name">{agent.name}</h2>
            <div className="rd-head-chips">
              <RdPlainChip>{agentKindLabel(agent.kind)}</RdPlainChip>
              {agent.kind === "conductor" ? (
                conductorRunning ? (
                  <span className="chip chip-green">
                    <span className="dot" />
                    動作中
                  </span>
                ) : snapshot.conductor?.stopped_by_human_at ? (
                  <span className="chip chip-gray">
                    <span className="dot" />
                    終了中
                  </span>
                ) : (
                  <span className="chip chip-amber">
                    <span className="dot" />
                    止まっている
                  </span>
                )
              ) : agent.enabled ? (
                <span className="chip chip-green">
                  <span className="dot" />
                  使う
                </span>
              ) : (
                <span className="chip chip-gray">
                  <span className="dot" />
                  使わない
                </span>
              )}
              <span className="chip chip-blue">
                <span className="dot" />
                作業中 {agent.active} /{" "}
                {agent.max_concurrency === null ? "上限なし" : agent.max_concurrency}
              </span>
            </div>
          </div>
          {agent.kind === "conductor" ? null : (
            <SettingsMenu
              name={agent.name}
              enabled={agent.enabled}
              max={agent.max_concurrency}
              controls={controls.controlsFor(agent)}
              hideUnlimitedCount
            />
          )}
        </div>

        {pool ? (
          <section className="rd-card rd-pool" aria-label="枠">
            <div
              className={
                poolWindows.length > 0 ? "res-pool-head" : "res-pool-head rd-pool-head-flat"
              }
            >
              <span className="res-pool-name">{pool.description || pool.id}</span>
              {poolStatusChip(pool, now)}
            </div>
            {poolWindows.length > 0 && pool.usage ? (
              <PoolUsageMeters
                usage={{ ...pool.usage, windows: poolWindows }}
                now={now}
                paused={null}
              />
            ) : null}
          </section>
        ) : null}

        <RdSection title="組める台">
          {fitHosts.length === 0 ? (
            <RdEmpty icon={<Server size={16} />}>組める台はありません</RdEmpty>
          ) : (
            fitHosts.map((host) => {
              const leases = detail.leases.filter((l) => l.host_id === host.id);
              return (
                <div key={host.id} className="rd-fit">
                  <div className="rd-row">
                    <a className="rd-row-name" href={routeHash({ kind: "host", hostId: host.id })}>
                      {host.name}
                    </a>
                    {host.connected === true ? (
                      <span className="chip chip-green">
                        <span className="dot" />
                        接続中
                      </span>
                    ) : host.connected === false ? (
                      <span className="chip chip-red">
                        <span className="dot" />
                        切れている
                      </span>
                    ) : (
                      <span className="chip chip-gray">
                        <span className="dot" />
                        未接続
                      </span>
                    )}
                    <span className="rd-row-count">
                      {host.active} /{" "}
                      {host.max_concurrency === null ? "上限なし" : host.max_concurrency}
                    </span>
                  </div>
                  {leases.map((lease) => (
                    <div key={lease.id} className="rd-subrow">
                      {lease.task_id ? (
                        <a href={routeHash({ kind: "task", taskId: lease.task_id })}>
                          {leaseTaskTitle(snapshot, lease)}
                        </a>
                      ) : (
                        <span>{leaseTaskTitle(snapshot, lease)}</span>
                      )}
                      <RdProjectChip snapshot={snapshot} projectId={lease.project_id} />
                    </div>
                  ))}
                </div>
              );
            })
          )}
          {unfitHosts.length > 0 ? (
            <RdUnfitBundle label={`組めない台 ${unfitHosts.length}`}>
              {unfitHosts.map((host) => (
                <div key={host.id} className="rd-row rd-row-unfit">
                  <a className="rd-row-name" href={routeHash({ kind: "host", hostId: host.id })}>
                    {host.name}
                  </a>
                  <RdMonoChips items={missingFor(agent, host)} />
                </div>
              ))}
            </RdUnfitBundle>
          ) : null}
        </RdSection>

        {agent.needs.length > 0 || agent.abilities.length > 0 ? (
          <RdSection title="条件">
            {agent.needs.length > 0 ? (
              <RdKvRow label="要るもの">
                <RdMonoChips items={agent.needs} />
              </RdKvRow>
            ) : null}
            {agent.abilities.length > 0 ? (
              <RdKvRow label="できること">
                <RdMonoChips items={agent.abilities} />
              </RdKvRow>
            ) : null}
          </RdSection>
        ) : null}

        <RdSection title="設定">
          {agent.kind === "muse" || agent.kind === "conductor" ? (
            <RdKvRow label={agent.kind === "muse" ? "操作する台" : "動いている台"}>
              {controlHost ? (
                <a
                  className="rd-kv-link"
                  href={routeHash({ kind: "host", hostId: controlHost.id })}
                >
                  {controlHost.name}
                </a>
              ) : (
                (controlHostId ?? "—")
              )}
            </RdKvRow>
          ) : (
            <RdKvRow label="モデル">{model}</RdKvRow>
          )}
        </RdSection>

        <RdWorkList snapshot={snapshot} leases={detail.leases} now={now} side="agent" />
        <RdTimeline snapshot={snapshot} events={detail.events} now={now} side="agent" />
      </div>
    </div>
  );
}

export function HostDetailView({
  detail,
  snapshot,
  now,
}: { detail: ConsoleHostDetail; snapshot: ConsoleSnapshot; now: Date }) {
  const allHosts = snapshot.hosts ?? [];
  const controls = useSettingsControls(
    allHosts.some((h) => h.id === detail.host.id) ? allHosts : [...allHosts, detail.host],
    (id) => `/api/hosts/${encodeURIComponent(id)}/settings`,
    { reorderUrl: "/api/hosts/reorder" },
  );
  const host = (controls.view.find((h) => h.id === detail.host.id) ??
    detail.host) as ConsoleHostItem;
  const agents = inPriorityOrder(snapshot.agents ?? []);
  const conductorFirst = (list: ConsoleAgentItem[]) =>
    [...list].sort((a, b) => Number(b.kind === "conductor") - Number(a.kind === "conductor"));
  const fitAgents = conductorFirst(agents.filter((a) => a.fit_host_ids.includes(host.id)));
  const unfitAgents = conductorFirst(agents.filter((a) => !a.fit_host_ids.includes(host.id)));
  const labelGroups: { head: string; labels: string[] }[] = [];
  for (const head of ["os", "tool", "key", "reach"]) {
    const labels = (host.labels ?? []).filter((l) => l.split(":")[0] === head);
    if (labels.length > 0) labelGroups.push({ head, labels });
  }
  for (const label of host.labels ?? []) {
    const head = label.split(":")[0] as string;
    if (["os", "tool", "key", "reach"].includes(head)) continue;
    const group = labelGroups.find((g) => g.head === head);
    if (group) group.labels.push(label);
    else labelGroups.push({ head, labels: [label] });
  }
  return (
    <div className="page-wrap">
      <div className="page-inner rd-inner">
        <div className="rd-head">
          <span className="res-avatar res-av-k res-avatar-lg" aria-hidden="true">
            {host.start === "container" ? <Cloud size={22} /> : <Laptop size={22} />}
          </span>
          <div className="rd-head-main">
            <h2 className="rd-head-name">{host.name}</h2>
            <div className="rd-head-chips">
              <RdPlainChip>{host.start === "container" ? "入れ物" : "中継の ssh"}</RdPlainChip>
              {!host.enabled ? (
                <span className="chip chip-gray">
                  <span className="dot" />
                  使わない
                </span>
              ) : host.connected === true ? (
                <span className="chip chip-green">
                  <span className="dot" />
                  接続中
                </span>
              ) : host.connected === false ? (
                <span className="chip chip-red">
                  <span className="dot" />
                  切れている
                </span>
              ) : null}
              <span className="chip chip-blue">
                <span className="dot" />
                作業中 {detail.leases.length}
                {host.max_concurrency === null ? "" : ` / ${host.max_concurrency}`}
              </span>
            </div>
          </div>
          <SettingsMenu
            name={host.name}
            enabled={host.enabled}
            max={host.max_concurrency}
            controls={controls.controlsFor(host)}
            hideUnlimitedCount
          />
        </div>

        <RdSection
          title="ラベル"
          right={
            labelGroups.length > 0 && host.labels_reported_at ? (
              <span className="rd-card-note">
                報告 {relativeText(host.labels_reported_at, now)}
              </span>
            ) : null
          }
        >
          {labelGroups.length === 0 ? (
            <RdEmpty icon={<Tag size={16} />}>台の報告はまだありません</RdEmpty>
          ) : (
            labelGroups.map((group) => (
              <RdKvRow key={group.head} label={group.head}>
                <RdMonoChips items={group.labels} />
              </RdKvRow>
            ))
          )}
        </RdSection>

        <RdSection title="設定">
          <RdKvRow label="同時に動かせる数">
            {host.max_concurrency === null ? "上限なし" : host.max_concurrency}
          </RdKvRow>
          <RdKvRow label="1 台に同じプロジェクトを 1 つ">
            {host.one_lease_per_project ? "はい" : "いいえ"}
          </RdKvRow>
        </RdSection>

        <RdSection title="組めるエージェント">
          {fitAgents.length === 0 ? (
            <RdEmpty icon={<Server size={16} />}>組めるエージェントはありません</RdEmpty>
          ) : (
            fitAgents.map((agent) => {
              const count = detail.leases.filter((l) => l.agent_id === agent.id).length;
              return (
                <div key={agent.id} className="rd-row">
                  <AgentAvatar
                    kind={agent.kind}
                    name={agent.name}
                    className="res-avatar"
                    size={20}
                  />
                  <a className="rd-row-name" href={routeHash({ kind: "agent", agentId: agent.id })}>
                    {agent.name}
                  </a>
                  {count > 0 ? <span className="rd-row-count">作業中 {count}</span> : null}
                </div>
              );
            })
          )}
          {unfitAgents.length > 0 ? (
            <RdUnfitBundle label={`組めないエージェント ${unfitAgents.length}`}>
              {unfitAgents.map((agent) => (
                <div key={agent.id} className="rd-row rd-row-unfit">
                  <AgentAvatar
                    kind={agent.kind}
                    name={agent.name}
                    className="res-avatar"
                    size={20}
                  />
                  <a className="rd-row-name" href={routeHash({ kind: "agent", agentId: agent.id })}>
                    {agent.name}
                  </a>
                  <RdMonoChips items={missingFor(agent, host)} />
                </div>
              ))}
            </RdUnfitBundle>
          ) : null}
        </RdSection>

        <RdWorkList snapshot={snapshot} leases={detail.leases} now={now} side="host" />
        <RdTimeline snapshot={snapshot} events={detail.events} now={now} side="host" />
      </div>
    </div>
  );
}

function ProjectChip({
  snapshot,
  projectId,
  link = false,
}: { snapshot: ConsoleSnapshot; projectId: string | null; link?: boolean }) {
  const project = (snapshot.projects ?? []).find((p) => p.id === projectId);
  if (!project) return null;
  const inner = (
    <>
      <ProjectMark project={project} />
      <span className="chip-project-name">{projectDisplayName(project)}</span>
    </>
  );
  if (link) {
    return (
      <a className="chip-project chip-project-link" href={`#/projects/${project.id}`}>
        {inner}
      </a>
    );
  }
  return <span className="chip-project">{inner}</span>;
}

/** 判断待ちの項目 (WorkPanel.dc.html, CN-21)。題とプロジェクト、人間にしてほしいことを出し、notes の全文は「全文を見る」でその場に開く */
function WaitingTaskItem({
  snapshot,
  task,
  now,
}: { snapshot: ConsoleSnapshot; task: ConsoleTaskItem; now: Date }) {
  const [expanded, setExpanded] = React.useState(false);
  const ask = taskHumanAction(task.data) ?? taskSummary(task.data);
  const why = taskWhyHuman(task.data);
  const where = taskHumanWhereLabel(task.data, ask ?? task.title);
  const explanations = explanationsFor(snapshot.conversation ?? [], task.id);
  const asking = pendingAskRefs(snapshot.conversation ?? []).has(task.id);
  return (
    <CtxTarget
      label="タスクのメニュー"
      excerpt={task.title}
      items={taskMenuItems(snapshot, task, true)}
    >
      <article className="panel-item waiting-task-card" data-waiting-task={task.id}>
        <span className="activity-icon amber" aria-hidden="true">
          <UserRound size={18} />
        </span>
        <div className="panel-item-main">
          <a className="panel-item-title" href={routeHash({ kind: "task", taskId: task.id })}>
            {task.title}
          </a>
          <div className="panel-chips">
            <ProjectChip snapshot={snapshot} projectId={task.project_id} />
            {where ? (
              <span className="panel-where-chip" data-human-where={task.id}>
                {where}
              </span>
            ) : null}
            <span className="activity-time">{relativeText(task.updated_at, now)}</span>
          </div>
          {ask ? (
            <div className="panel-ask">
              <span className="panel-ask-label">あなたにしてほしいこと</span>
              <span className="panel-ask-text">{ask}</span>
            </div>
          ) : null}
          {why ? (
            <div className="panel-why">
              <span className="panel-why-label">なぜあなたか</span>
              <span className="panel-why-text">{why}</span>
            </div>
          ) : null}
          {asking ? (
            <span className="ask-pending-chip" data-ask-pending={task.id}>
              <LoaderCircle size={12} className="spin" />
              詳しく聞いています
            </span>
          ) : null}
          {explanations.map((ex) => (
            <div className="ask-explanation" data-ask-explanation={task.id} key={ex.id}>
              <div className="ask-explanation-label">Conductor からの説明</div>
              <Markdown>{ex.text ?? ""}</Markdown>
            </div>
          ))}
          {task.notes ? (
            <>
              {expanded ? (
                // CN-28: 全文は高さ (grid-template-rows 0fr→1fr) で開く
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
                onClick={() => setExpanded(!expanded)}
              >
                {expanded ? (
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
          ) : null}
          <WaitingTaskActions task={task} snapshot={snapshot} />
        </div>
      </article>
    </CtxTarget>
  );
}

/**
 * FIX-56 / FIX-61: 判断の進み具合 (束・済ませた記録・帯・選択) は AppView に1つだけ持つ。
 * DecisionStack はパネルとシートで作り直されるので、そこに持つとシートを
 * 閉じて開き直したときに記録が消え、答えた判断がまた出てしまう。
 *
 * FIX-61 の数え方 (束モデル): 「束」は画面の中で持つ (Hub の決めたものでは数えない)。
 * 束 = ページを開いた時点の判断待ち (created_at 順)。そのあと届いた判断は束の末尾に足す。
 * 右上は「i / N」: N は束の件数、i は束の中で済ませた数 (決めた + あとで) + 1。
 * 束のすべてを済ませたら、束をそのときの判断待ち (あとでにしたもの + 新しく届いたもの)
 * で作り直して i を 1 に戻す。ページを読み込み直したときも同じく作り直す。
 */
interface DecisionSession {
  /** 束の id の並び (created_at 順 + 後から届いたものを末尾へ) */
  bundleIds: string[];
  /** 束の中で済ませたもの (id → 決めた / あとで) */
  states: Record<string, "decided" | "later">;
  /** ここで決めたものの答え (id → 答え) */
  decidedAnswers: Record<string, string>;
  /** いま見ている判断の id */
  currentId: string | null;
  /** i: 束の中で済ませた数 + 1 */
  position: number;
  /** N: 束の件数 */
  total: number;
  /** このあと: 束の中で、いま見ているもの以外のまだ済ませていないもの */
  restIds: string[];
  /** 束の中で決めたものの id (束の順) */
  decidedIds: string[];
  selection: number | "free" | null;
  freeText: string;
  banner: { id: string; answer: string } | null;
  /** 「詳しく聞く」を押したカードの id。答えたことにはせず、カードは残したまま印を付ける */
  askedIds: string[];
  setSelection: (next: number | "free" | null) => void;
  setFreeText: (next: string) => void;
  decide: (id: string, answer: string) => void;
  undo: () => void;
  later: () => void;
  ask: () => void;
  jumpTo: (id: string) => void;
}

function useDecisionSession(questions: ConsoleSnapshot["agenda"]): DecisionSession {
  const sortedOpen = questions
    .slice()
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  const openIds = sortedOpen.map((q) => q.id);
  const openKey = openIds.join(",");
  const [bundle, setBundle] = React.useState<string[] | null>(null);
  const [states, setStates] = React.useState<Record<string, "decided" | "later">>({});
  const [decidedAnswers, setDecidedAnswers] = React.useState<Record<string, string>>({});
  const [cursorId, setCursorId] = React.useState<string | null>(null);
  const [selection, setSelection] = React.useState<number | "free" | null>(null);
  const [freeText, setFreeText] = React.useState("");
  const [askedIds, setAskedIds] = React.useState<string[]>([]);
  const [banner, setBanner] = React.useState<{ id: string; answer: string } | null>(null);
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  // この画面で決めたものは、Hub の反映が遅れても束へ戻さない
  const decidedRef = React.useRef<Set<string>>(new Set());

  // 束の初期化 (ページを開いた時点の判断待ち) と、後から届いた判断の末尾への追加
  // biome-ignore lint/correctness/useExhaustiveDependencies: open の並びが変わったときだけ確かめる
  React.useEffect(() => {
    setBundle((prev) => {
      if (prev === null) return openIds;
      const known = new Set(prev);
      const added = openIds.filter(
        (id) => !known.has(id) && states[id] === undefined && !decidedRef.current.has(id),
      );
      return added.length > 0 ? [...prev, ...added] : prev;
    });
  }, [openKey]);

  const bundleIds = bundle ?? openIds;
  const doneCount = bundleIds.filter((id) => states[id] !== undefined).length;
  const allDone = bundleIds.length > 0 && doneCount === bundleIds.length;

  // 束のすべてを済ませたら、そのときの判断待ちで束を作り直して 1 から始める
  // biome-ignore lint/correctness/useExhaustiveDependencies: 済ませ終わった瞬間だけ行う
  React.useEffect(() => {
    if (!allDone) return;
    const next = openIds.filter((id) => states[id] !== "decided");
    setBundle(next);
    setStates({});
    setDecidedAnswers({});
    setCursorId(null);
  }, [allDone, openKey]);

  React.useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  const openSet = new Set(openIds);
  const pendingIds = bundleIds.filter((id) => states[id] === undefined && openSet.has(id));
  const currentId =
    cursorId !== null && pendingIds.includes(cursorId) ? cursorId : (pendingIds[0] ?? null);
  const position = Math.min(doneCount + 1, Math.max(bundleIds.length, 1));
  const restIds = pendingIds.filter((id) => id !== currentId);
  const decidedIds = bundleIds.filter((id) => states[id] === "decided");

  const resetChoice = () => {
    setSelection(null);
    setFreeText("");
  };

  const decide = (id: string, answer: string) => {
    decidedRef.current.add(id);
    setBanner({ id, answer });
    setStates((prev) => ({ ...prev, [id]: "decided" }));
    setDecidedAnswers((prev) => ({ ...prev, [id]: answer }));
    if (cursorId === id) setCursorId(null);
    resetChoice();
    if (timerRef.current) clearTimeout(timerRef.current);
    // 伝えた帯は5秒で消える。その間も次のカードは出たままにする
    timerRef.current = setTimeout(() => setBanner(null), 5000);
  };

  const undo = () => {
    if (!banner) return;
    if (timerRef.current) clearTimeout(timerRef.current);
    const id = banner.id;
    decidedRef.current.delete(id);
    setBanner(null);
    setStates((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setCursorId(id);
    resetChoice();
  };

  const later = () => {
    if (currentId === null) return;
    const id = currentId;
    setStates((prev) => ({ ...prev, [id]: "later" }));
    // 次にまだ済ませていないものを指す (無ければ導出の先頭に戻る)
    const after = bundleIds.filter((b) => b !== id && states[b] === undefined && openSet.has(b));
    setCursorId(after[0] ?? null);
    resetChoice();
  };

  const jumpTo = (id: string) => {
    setCursorId(id);
    resetChoice();
  };

  // 「詳しく聞く」: カードは答えずに残し、印だけを付ける。束の数え方は「あとで」と
  // 同じ (決めたことにはしない) なので states には入れず、区切りは薄い塗りにする
  const ask = () => {
    if (currentId === null) return;
    setAskedIds((prev) => (prev.includes(currentId) ? prev : [...prev, currentId]));
  };

  return {
    bundleIds,
    states,
    decidedAnswers,
    currentId,
    position,
    total: bundleIds.length,
    restIds,
    decidedIds,
    selection,
    freeText,
    banner,
    askedIds,
    setSelection,
    setFreeText,
    decide,
    undo,
    later,
    ask,
    jumpTo,
  };
}

/** CN-29: 判断のカード。1件ずつ出し、選んで「決める」で answer を送る */
function DecisionStack({
  snapshot,
  now,
  variant = "panel",
  session,
}: {
  snapshot: ConsoleSnapshot;
  now: Date;
  variant?: "panel" | "sheet";
  session?: DecisionSession;
}) {
  const vm = buildViewModel(snapshot, now);
  const questions = vm.questions;
  const local = useDecisionSession(questions);
  const {
    bundleIds,
    states,
    decidedAnswers,
    currentId,
    position,
    total,
    restIds,
    decidedIds,
    selection,
    freeText,
    banner,
    askedIds,
    setSelection,
    setFreeText,
    decide,
    undo,
    later,
    ask,
    jumpTo,
  } = session ?? local;
  // 決めたものの表示 (スナップショットの束 + ここで決めたもの)。既定は閉じたまま
  const [doneOpen, setDoneOpen] = React.useState(false);
  const decidedItems = decidedIds
    .map((id) => vm.decidedQuestions.find((q) => q.id === id) ?? questions.find((q) => q.id === id))
    .filter((q) => q !== undefined);
  const projectFor = (q: ConsoleAgendaItem) => {
    const p = parseDecisionContent(q.content);
    return (
      (snapshot.projects ?? []).find((x) => x.name === p.projectName) ??
      (snapshot.projects ?? []).find((x) => x.id === q.ref)
    );
  };

  const bannerEl = banner ? (
    <output className="decision-banner">
      <span className="decision-banner-icon">
        <CircleCheck size={16} />
      </span>
      <span className="decision-banner-text">
        <strong>{banner.answer}</strong> と伝えました · 次の判断へ
      </span>
      <button
        type="button"
        className="decision-undo"
        data-action="unanswer"
        data-ref={banner.id}
        onClick={undo}
      >
        取り消す
      </button>
    </output>
  ) : null;

  const current = questions.find((q) => q.id === currentId);
  if (!current) {
    // FIX-56: 最後の1件を決めたら、帯と「判断待ちはありません」だけを出す
    if (!banner && decidedIds.length === 0) return null;
    return (
      <div className={`decision-stack${variant === "sheet" ? " sheet" : ""}`}>
        {bannerEl}
        <div className="decision-empty">判断待ちはありません</div>
      </div>
    );
  }
  // FIX-61: 番号は束モデルの i / N (session が数える)
  const parsed = parseDecisionContent(current.content);
  const explanations = explanationsFor(snapshot.conversation ?? [], current.id);
  // 印は会話の状態が正本 (伝言が届き、説明がまだ無い間)。押した直後の楽観表示として
  // session の askedIds も見るが、説明が付いたら外す
  const asking =
    explanations.length === 0 &&
    (pendingAskRefs(snapshot.conversation ?? []).has(current.id) || askedIds.includes(current.id));
  const project =
    snapshot.projects.find((p) => p.name === parsed.projectName) ??
    snapshot.projects.find((p) => p.id === current.ref);
  const chipName = project ? projectDisplayName(project) : (parsed.projectName ?? "判断");
  const options = current.options.map(parseDecisionOption);
  const answerText =
    selection === "free"
      ? freeText.trim()
      : selection !== null
        ? (options[selection]?.text ?? "")
        : "";
  const canDecide = selection === "free" ? freeText.trim() !== "" : selection !== null;
  const rest = restIds
    .map((id) => questions.find((q) => q.id === id))
    .filter((q) => q !== undefined);

  return (
    <div className={`decision-stack${variant === "sheet" ? " sheet" : ""}`}>
      {/* FIX-56: 帯は次のカードの上に重ねて出す。カードはすぐ次へ進む */}
      {bannerEl}
      {/* FIX-56: カードは判断ごとに作り直す。決めるボタンの DOM を次のカードと
          使い回すと、client の伝言送信 (document の click で data-* を読む) が
          次の判断の ref と空の text を拾ってしまう */}
      <article className="decision-card" key={current.id}>
        <div className="decision-head">
          <span className="decision-chip">
            <ProjectMark project={project} seed={chipName} />
            {chipName}
          </span>
          <span className="decision-count">
            {position} / {total}
          </span>
        </div>
        <div className="decision-progress" aria-hidden="true">
          {bundleIds.map((id) => {
            // FIX-61: 決めたものは塗り、あとでは薄い塗り、いま見ているものは塗りで太く、まだは灰
            // 「詳しく聞く」も決めたことにはしないので、あとでと同じ薄い塗りにする
            const asked =
              states[id] !== "decided" &&
              (askedIds.includes(id) || pendingAskRefs(snapshot.conversation ?? []).has(id));
            const cls =
              states[id] === "decided"
                ? "filled"
                : states[id] === "later" || asked
                  ? id === current.id
                    ? "later current"
                    : "later"
                  : id === current.id
                    ? "filled current"
                    : undefined;
            return <span key={id} className={cls} />;
          })}
        </div>
        <h3 className="decision-q">
          <LinkedText text={parsed.question} />
        </h3>
        {parsed.supplement ? (
          <div className="decision-sup">
            <Markdown>{parsed.supplement}</Markdown>
          </div>
        ) : null}
        <AttachmentImages attachments={current.attachments} className="decision-attachments" />
        {asking ? (
          <span className="ask-pending-chip" data-ask-pending={current.id}>
            <LoaderCircle size={12} className="spin" />
            詳しく聞いています
          </span>
        ) : null}
        {explanations.map((ex) => (
          <div className="ask-explanation" data-ask-explanation={current.id} key={ex.id}>
            <div className="ask-explanation-label">Conductor からの説明</div>
            <Markdown>{ex.text ?? ""}</Markdown>
            <AttachmentImages attachments={ex.attachments} className="decision-attachments" />
          </div>
        ))}
        <div className="decision-options">
          {options.map((opt, i) => (
            <button
              type="button"
              key={`${opt.label}-${i}`}
              aria-pressed={selection === i}
              className={`decision-option${selection === i ? " selected" : ""}`}
              data-decision-option={i}
              onClick={() => setSelection(i)}
            >
              <span className="decision-radio" aria-hidden="true" />
              <span className="decision-option-label">{opt.label}</span>
              {opt.recommended ? <span className="decision-rec">おすすめ</span> : null}
            </button>
          ))}
          <button
            type="button"
            aria-pressed={selection === "free"}
            className={`decision-option free${selection === "free" ? " selected" : ""}`}
            data-decision-free
            onClick={() => setSelection("free")}
          >
            <span className="decision-radio" aria-hidden="true" />
            <span className="decision-option-label">
              <PencilLine size={15} /> 自分で書く
            </span>
          </button>
          {selection === "free" ? (
            <textarea
              className="decision-free-input"
              data-decision-free-input
              rows={3}
              value={freeText}
              placeholder="答えを書く"
              aria-label="答えを書く"
              onChange={(e) => setFreeText((e.target as HTMLTextAreaElement).value)}
            />
          ) : null}
        </div>
        <div className="decision-foot">
          <button type="button" className="decision-later" data-decision-later onClick={later}>
            あとで
          </button>
          <button
            type="button"
            className="decision-ask"
            data-ask-about={current.id}
            disabled={asking}
            onClick={() => {
              ask();
              window.dispatchEvent(
                new CustomEvent("qt-menu-action", {
                  detail: {
                    action: "note",
                    ref: current.id,
                    text: askAboutText(parsed.question),
                  },
                }),
              );
            }}
          >
            <CircleHelp size={16} /> 詳しく聞く
          </button>
          <button
            type="button"
            className="decision-decide"
            data-action="answer"
            data-ref={current.id}
            data-text={answerText}
            disabled={!canDecide}
            onClick={() => decide(current.id, answerText)}
          >
            決める <ArrowRight size={16} />
          </button>
        </div>
      </article>
      {rest.length > 0 || decidedItems.length > 0 ? (
        <div className="decision-lists">
          {rest.length > 0 ? (
            <>
              <div className="decision-list-head">このあと {rest.length} 件</div>
              <div className="decision-rest">
                {rest.map((q) => (
                  <button
                    type="button"
                    key={q.id}
                    className="decision-rest-item"
                    data-decision-rest={q.id}
                    onClick={() => jumpTo(q.id)}
                  >
                    <span className="decision-rest-mark">
                      <ProjectMark
                        project={projectFor(q)}
                        seed={parseDecisionContent(q.content).projectName ?? "判断"}
                      />
                    </span>
                    {(q.attachments ?? []).length > 0 ? (
                      <AttachmentThumb
                        className="decision-rest-thumb"
                        id={(q.attachments ?? [])[0]?.id ?? ""}
                      />
                    ) : null}
                    <span className="decision-rest-title">
                      {parseDecisionContent(q.content).question}
                    </span>
                    <ChevronRight size={16} className="decision-rest-chevron" />
                  </button>
                ))}
              </div>
            </>
          ) : null}
          {decidedItems.length > 0 ? (
            <>
              <button
                type="button"
                className="decision-done-toggle"
                data-decision-done-toggle="true"
                aria-expanded={doneOpen}
                onClick={() => setDoneOpen((v) => !v)}
              >
                <span className="decision-done-check">
                  <Check size={16} />
                </span>
                <span className="decision-done-label">決めた {decidedItems.length} 件</span>
                <ChevronDown
                  size={16}
                  className={`decision-rest-chevron${doneOpen ? " open" : ""}`}
                />
              </button>
              {doneOpen ? (
                <div className="decision-rest">
                  {decidedItems.map((q) => (
                    <div key={q.id} className="decision-rest-item decided">
                      <span className="decision-rest-mark">
                        <ProjectMark
                          project={projectFor(q)}
                          seed={parseDecisionContent(q.content).projectName ?? "判断"}
                        />
                      </span>
                      {(q.attachments ?? []).length > 0 ? (
                        <AttachmentThumb
                          className="decision-rest-thumb"
                          id={(q.attachments ?? [])[0]?.id ?? ""}
                        />
                      ) : null}
                      <span className="decision-rest-title decided">
                        {parseDecisionContent(q.content).question}
                      </span>
                      {decidedAnswers[q.id] ? (
                        <span className="decision-rest-answer">{decidedAnswers[q.id]}</span>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** 作業パネルの「稼働中」の1件 (WorkPanel.dc.html) */
function PanelLeaseItem({
  lease,
  snapshot,
  now,
  tinted,
}: { lease: ConsoleLeaseItem; snapshot: ConsoleSnapshot; now: Date; tinted: boolean }) {
  const task = snapshot.tasks.find((t) => t.id === lease.task_id);
  const executor = (snapshot.executors ?? []).find((e) => e.id === lease.executor_id);
  const last = lease.last_activity_at ?? lease.latest_worker_status_at ?? lease.acquired_at;
  const card = (
    <article className={`panel-item${tinted ? " tinted" : ""}`} data-panel-lease={lease.id}>
      <span className="activity-icon blue" aria-hidden="true">
        <Activity size={18} />
      </span>
      <div className="panel-item-main">
        <div className="panel-item-head">
          {task ? (
            <a className="panel-item-title" href={routeHash({ kind: "task", taskId: task.id })}>
              {task.title}
            </a>
          ) : (
            <span className="panel-item-title">{lease.task_id ?? lease.id}</span>
          )}
          {task ? (
            <NavMoreButton label="タスクのメニュー" items={taskMenuItems(snapshot, task, false)} />
          ) : null}
        </div>
        <div className="panel-chips">
          <ProjectChip snapshot={snapshot} projectId={lease.project_id} />
          <span className="chip-project panel-chip-muted">
            {executor?.name ?? lease.executor_id}
          </span>
        </div>
        {lease.activity_text ? <p className="panel-item-now">{lease.activity_text}</p> : null}
        <div className="panel-item-last">最後の動き {relativeText(last, now)}</div>
      </div>
    </article>
  );
  // 「…」と右クリックは同じメニュー。画面の最前面に出るので会話の欄の後ろに隠れない
  return task ? (
    <CtxTarget
      label="タスクのメニュー"
      excerpt={task.title}
      items={taskMenuItems(snapshot, task, false)}
    >
      {card}
    </CtxTarget>
  ) : (
    card
  );
}

function PanelRecentList({ snapshot, now }: { snapshot: ConsoleSnapshot; now: Date }) {
  const [limit, setLimit] = React.useState(8);
  const events = filterConsoleEvents(snapshot.events);
  if (events.length === 0) {
    return (
      <div className="empty-state">
        <Inbox size={24} />
        <span>最近の出来事はありません</span>
      </div>
    );
  }
  return (
    <>
      {/* 人間が1行の形より読みやすいと言った、前の出来事の項目の形 (アイコンの丸・題・プロジェクトと時刻・説明) */}
      {events.slice(0, limit).map((ev, i) => {
        const view = describeRecentEvent(ev, snapshot);
        const href = view.taskId ? routeHash({ kind: "task", taskId: view.taskId }) : view.href;
        return (
          <article
            className={`activity-item panel-event-item${i % 2 === 1 ? " tinted" : ""}`}
            key={ev.seq}
          >
            <span className={`activity-icon ${view.tone}`}>{recentEventIconNode(view.icon)}</span>
            <div className="activity-main">
              <div className="activity-title" style={{ fontWeight: 500 }}>
                {href ? <a href={href}>{view.title}</a> : view.title}
              </div>
              <div className="activity-meta">
                <ProjectChip snapshot={snapshot} projectId={view.projectId} link />
                <span className="activity-time">{relativeText(ev.created_at, now)}</span>
              </div>
              {view.desc ? <p className="activity-desc">{view.desc}</p> : null}
            </div>
          </article>
        );
      })}
      {events.length > limit && limit < 20 ? (
        <button type="button" className="panel-more-btn" onClick={() => setLimit(20)}>
          もっと見る
          <ChevronDown size={14} strokeWidth={2} />
        </button>
      ) : null}
    </>
  );
}

const PR_REVIEW_ICONS: Record<PrReviewStatus, React.ReactNode> = {
  ok: <CircleCheck size={16} strokeWidth={2} />,
  running: <Clock size={16} strokeWidth={2} />,
  changes: <MessageCircleWarning size={16} strokeWidth={2} />,
  fail: <CircleX size={16} strokeWidth={2} />,
  draft: <CircleDashed size={16} strokeWidth={2} />,
  none: <CircleMinus size={16} strokeWidth={2} />,
};

/** レビュー待ちの行のメニューの項目 */
function prMenuItems(pr: ConsolePrItem, url: string | null): CtxMenuItem[] {
  const items: CtxMenuItem[] = [];
  if (url) {
    items.push({
      label: "PR を開く",
      icon: <GitPullRequest size={18} />,
      onSelect: () => {
        window.open(url, "_blank", "noopener");
      },
    });
  }
  if (pr.task_id) {
    const href = routeHash({ kind: "task", taskId: pr.task_id });
    items.push({
      label: "タスクを開く",
      icon: <ArrowRight size={18} />,
      onSelect: () => {
        window.location.hash = href;
      },
    });
  }
  if (url) {
    items.push({
      label: "URL をコピー",
      icon: <Copy size={18} />,
      onSelect: () => copyWithToast(url),
    });
  }
  return items;
}

/** パネルの下の欄 (レビュー待ち)。どのタブでも出す */
function PanelBottom({ snapshot }: { snapshot: ConsoleSnapshot }) {
  const reviews = panelReviewRows(snapshot);
  if (reviews.length === 0) return null;
  return (
    <div className="panel-bottom">
      {reviews.length > 0 ? (
        <section className="panel-section" aria-label="レビュー待ち" data-panel-review>
          <div className="panel-section-head">
            <span className="panel-section-title">レビュー待ち</span>
            <span className="panel-section-count">{reviews.length}</span>
          </div>
          {reviews.map(({ pr, status }) => {
            const url = pr.url ?? prUrl(pr.ref);
            const num = prNumber(pr.ref);
            const label = PR_REVIEW_LABELS[status];
            const items = prMenuItems(pr, url);
            const inner = (
              <>
                <span
                  className={`panel-row-icon pr-${status}`}
                  role="img"
                  aria-label={label}
                  title={label}
                >
                  {PR_REVIEW_ICONS[status]}
                </span>
                {num ? <span className="panel-row-num">#{num}</span> : null}
                <span className="panel-row-title">{pr.title ?? pr.task_title ?? pr.ref}</span>
              </>
            );
            return (
              <CtxTarget
                key={pr.id}
                label="PR のメニュー"
                excerpt={pr.title ?? pr.ref}
                items={items}
              >
                <div className="panel-row" data-review-row={status}>
                  {url ? (
                    <a
                      className="panel-row-link"
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`PR #${num ?? pr.ref} を GitHub で開く`}
                    >
                      {inner}
                    </a>
                  ) : (
                    <span className="panel-row-link">{inner}</span>
                  )}
                  <NavMoreButton label="PR のメニュー" items={items} above />
                </div>
              </CtxTarget>
            );
          })}
        </section>
      ) : null}
    </div>
  );
}

function RightPanelContent({
  snapshot,
  now,
  decisionSession,
  inSheet,
  tab,
  onTabChange,
}: {
  snapshot: ConsoleSnapshot;
  now: Date;
  decisionSession?: DecisionSession;
  /** FIX-61 (4): シートの中では閉じるボタンをシート側の1つだけにする */
  inSheet?: boolean;
  /** タブの状態は AppView が持ち、スワイプでのタブ移動と共有する */
  tab: PanelTab;
  onTabChange: (tab: PanelTab) => void;
}) {
  const vm = buildViewModel(snapshot, now);
  const setTab = onTabChange;
  const conductor = vm.conductor;
  const running = panelRunningLeases(snapshot);
  const cards: {
    key: PanelTab;
    icon: React.ReactNode;
    num: number;
    label: string;
    panel: string;
  }[] = [
    {
      key: "waiting",
      icon: <UserRound size={16} strokeWidth={2} />,
      num: vm.questions.length + vm.waitingTasks.length,
      label: "あなた待ち",
      panel: "あなた待ちの一覧",
    },
    {
      key: "running",
      icon: <Activity size={16} strokeWidth={2} />,
      num: running.length,
      label: "稼働中",
      panel: "稼働中の一覧",
    },
    {
      key: "recent",
      icon: <Clock size={16} strokeWidth={2} />,
      num: recentEventCount(snapshot.events, now),
      label: "最近",
      panel: "最近の出来事",
    },
  ];
  const status = conductor ? (
    conductorUsageLimitUntil(conductor, now) ? (
      <div className="panel-status is-stale conductor-usage-limit">
        <span className="status-dot" style={{ background: "var(--amber)" }} />
        {`上限で止まっている（${formatHm(conductorUsageLimitUntil(conductor, now) as string)} まで）`}
      </div>
    ) : vm.conductorStale ? (
      <div className="panel-status is-stale conductor-stale">
        <span className="status-dot" style={{ background: "var(--red)" }} />
        止まっている
      </div>
    ) : conductor.state === "working" ? (
      <div className="panel-status">
        <span className="status-dot" style={{ background: "var(--green)" }} />
        作業中
        {conductor.turn_started_at ? ` · ${formatHm(conductor.turn_started_at)} から` : ""}
      </div>
    ) : (
      <div className="panel-status">
        <span className="status-dot" style={{ background: "var(--faint)" }} />
        待機中
        {conductor.turn_completed_at
          ? ` · 最後の返事 ${formatHm(conductor.turn_completed_at)}`
          : ""}
      </div>
    )
  ) : (
    <div className="panel-status">
      <span className="status-dot" style={{ background: "var(--faint)" }} />
      様子はまだありません
    </div>
  );
  const current = cards.find((c) => c.key === tab) as (typeof cards)[number];
  return (
    <>
      <div className="panel-identity">
        <div className="panel-avatar" aria-hidden="true">
          <Bot size={20} />
        </div>
        <div className="panel-who">
          <div className="panel-name">Conductor</div>
          {status}
        </div>
        {inSheet ? null : (
          <button
            type="button"
            className="icon-button panel-close"
            data-panel-close
            aria-label="作業パネルを閉じる"
          >
            <X size={18} />
          </button>
        )}
      </div>
      <div className="panel-cards">
        {cards.map((c) => (
          <button
            key={c.key}
            type="button"
            aria-pressed={tab === c.key}
            className={`panel-card is-${c.key}${tab === c.key ? " is-active" : ""}${c.num > 0 ? " has-items" : ""}`}
            data-panel-tab={c.key}
            onClick={() => setTab(c.key)}
          >
            <span className="panel-card-icon" aria-hidden="true">
              {c.icon}
            </span>
            <span className="panel-card-num">{c.num}</span>
            <span className="panel-card-label">{c.label}</span>
          </button>
        ))}
      </div>
      {/* カードと同じタブを指すピルの帯 (Muse の UI のセグメント)。選んだピルは帯の中を滑る */}
      <div className="panel-tabs" role="tablist" aria-label="作業パネルの表示">
        <span
          className="panel-tab-pill"
          aria-hidden="true"
          data-index={cards.findIndex((c) => c.key === tab)}
        />
        {cards.map((c) => (
          <button
            key={c.key}
            type="button"
            role="tab"
            aria-selected={tab === c.key}
            className={`panel-tab${tab === c.key ? " is-active" : ""}`}
            data-panel-pill={c.key}
            onClick={() => setTab(c.key)}
          >
            {c.label}
          </button>
        ))}
      </div>
      <div
        className="activity-list panel-tab-panel"
        role="tabpanel"
        aria-label={current.panel}
        key={tab}
      >
        {tab === "waiting" ? (
          <>
            {vm.questions.length === 0 && vm.waitingTasks.length === 0 ? (
              <div className="empty-state">
                <Inbox size={24} />
                <span>あなた待ちはありません</span>
              </div>
            ) : null}
            {vm.questions.length > 0 ? (
              <WaitingSectionHead label="判断" count={vm.questions.length} />
            ) : null}
            {/* CN-29: 判断は1件ずつカードで出す */}
            <DecisionStack snapshot={snapshot} now={now} session={decisionSession} />
            {vm.waitingTasks.length > 0 ? (
              <WaitingSectionHead label="作業" count={vm.waitingTasks.length} />
            ) : null}
            {vm.waitingTasks.map((task) => (
              <WaitingTaskItem key={task.id} snapshot={snapshot} task={task} now={now} />
            ))}
          </>
        ) : tab === "running" ? (
          <>
            {running.length === 0 ? (
              <div className="empty-state">
                <Inbox size={24} />
                <span>稼働中はありません</span>
              </div>
            ) : null}
            {running.map((lease, i) => (
              <PanelLeaseItem
                key={lease.id}
                lease={lease}
                snapshot={snapshot}
                now={now}
                tinted={i % 2 === 1}
              />
            ))}
          </>
        ) : (
          <PanelRecentList snapshot={snapshot} now={now} />
        )}
      </div>
      <PanelBottom snapshot={snapshot} />
    </>
  );
}

function SidebarContent({
  snapshot,
  now,
  route,
}: { snapshot: ConsoleSnapshot; now: Date; route: ConsoleRoute }) {
  const vm = buildViewModel(snapshot, now);
  const activeLeaseCount = workingLeaseCount(snapshot);
  const hosts = snapshot.hosts ?? [];
  // FIX-66: プロジェクトの並び替え。表示の順はまず Hub の sort_order (vm の順) で、
  // 並び替えた直後は保存の成否が分かるまで手元の順 (localIds) で出す。
  // 「プロジェクト無し」は常に対象外で末尾に置く
  const realProjects = vm.sidebarProjects.filter((p) => p.id !== null);
  const noneProject = vm.sidebarProjects.find((p) => p.id === null) ?? null;
  const serverIds = realProjects.map((p) => p.id as string);
  const [localIds, setLocalIds] = React.useState<string[] | null>(null);
  const [dragId, setDragId] = React.useState<string | null>(null);
  const [dropIndex, setDropIndex] = React.useState<number | null>(null);
  const [saveError, setSaveError] = React.useState(false);
  const orderedIds =
    localIds !== null &&
    localIds.length === serverIds.length &&
    localIds.every((id) => serverIds.includes(id))
      ? localIds
      : serverIds;
  const projectById = new Map(realProjects.map((p) => [p.id as string, p] as const));
  // 隠す・戻すは押したその場で手元に出し、Hub の値が追いつくまで手元の値を優先する
  const [hiddenLocal, setHiddenLocal] = React.useState<Record<string, boolean>>({});
  const serverHiddenKey = JSON.stringify(realProjects.map((p) => [p.id, p.hidden]));
  React.useEffect(() => {
    const server = new Map(JSON.parse(serverHiddenKey) as [string, boolean][]);
    setHiddenLocal((prev) => {
      const next = Object.fromEntries(
        Object.entries(prev).filter(([id, hidden]) => server.get(id) !== hidden),
      );
      return Object.keys(next).length === Object.keys(prev).length ? prev : next;
    });
  }, [serverHiddenKey]);
  const isHidden = (id: string) => hiddenLocal[id] ?? projectById.get(id)?.hidden ?? false;
  const hiddenSet = new Set(orderedIds.filter(isHidden));
  const visibleIds = visibleProjectIds(orderedIds, hiddenSet);
  const orderedProjects = orderedIds.flatMap((id) => {
    const found = projectById.get(id);
    return found ? [found] : [];
  });
  const visibleProjects = orderedProjects.filter((p) => !hiddenSet.has(p.id as string));
  const hiddenProjects = orderedProjects.filter((p) => hiddenSet.has(p.id as string));
  const displayProjects = noneProject ? [...visibleProjects, noneProject] : visibleProjects;
  const [hiddenOpen, setHiddenOpen] = React.useState(readHiddenProjectsOpen);
  const applyOrder = (next: string[]) => {
    const prev = orderedIds;
    setLocalIds(next);
    setSaveError(false);
    void (async () => {
      try {
        const res = await apiFetch("/api/projects/reorder", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ids: next }),
        });
        if (!res.ok) throw new Error("並びを保存できませんでした");
        const body = (await res.json().catch(() => null)) as { ok?: boolean } | null;
        if (body?.ok === false) throw new Error("並びを保存できませんでした");
      } catch {
        // 保存できなければ元の順へ戻して知らせる
        setLocalIds(prev);
        setSaveError(true);
      }
    })();
  };
  // 上へ・下へと引きずりは見えている行どうしで動かし、Hub へは隠したものも含めた全件の並びを送る
  const moveProject = (id: string, dir: -1 | 1) => {
    const next = moveVisibleProject(orderedIds, hiddenSet, id, dir);
    if (next) applyOrder(next);
  };
  const commitDrop = () => {
    if (dragId === null || dropIndex === null) return;
    const from = visibleIds.indexOf(dragId);
    setDragId(null);
    setDropIndex(null);
    if (from < 0) return;
    const nextVisible = [...visibleIds];
    nextVisible.splice(from, 1);
    nextVisible.splice(dropIndex > from ? dropIndex - 1 : dropIndex, 0, dragId);
    const next = mergeVisibleProjectOrder(orderedIds, hiddenSet, nextVisible);
    if (next.some((v, i) => v !== orderedIds[i])) applyOrder(next);
  };
  const setProjectHidden = (id: string, hidden: boolean) => {
    setHiddenLocal((prev) => ({ ...prev, [id]: hidden }));
    setSaveError(false);
    void (async () => {
      try {
        const res = await apiFetch(`/api/projects/${encodeURIComponent(id)}/hidden`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ hidden }),
        });
        if (!res.ok) throw new Error("保存できませんでした");
        const body = (await res.json().catch(() => null)) as { ok?: boolean } | null;
        if (body?.ok === false) throw new Error("保存できませんでした");
      } catch {
        // 送れなければ手元の値を捨てて Hub の値へ戻し、並びと同じ1行で知らせる
        setHiddenLocal((prev) => {
          const { [id]: _dropped, ...rest } = prev;
          return rest;
        });
        setSaveError(true);
      }
    })();
  };
  const hideProject = (id: string, name: string) => {
    setProjectHidden(id, true);
    showUndoToast(hiddenProjectMessage(name), () => setProjectHidden(id, false));
  };
  const toggleHiddenOpen = () => {
    const next = !hiddenOpen;
    setHiddenOpen(next);
    writeHiddenProjectsOpen(next);
  };
  const dragFrom = dragId !== null ? visibleIds.indexOf(dragId) : -1;
  const showLineAt = (k: number) =>
    dragId !== null && dropIndex === k && k !== dragFrom && k !== dragFrom + 1;
  // CN-28: 入れ替わりの動きは 200ms。reduced-motion では動かさない
  const rowEls = React.useRef(new Map<string, HTMLElement>());
  const prevTops = React.useRef(new Map<string, number>());
  React.useLayoutEffect(() => {
    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    for (const id of orderedIds) {
      const el = rowEls.current.get(id);
      if (!el) continue;
      const top = el.getBoundingClientRect().top;
      const prev = prevTops.current.get(id);
      if (!reduced && prev !== undefined && prev !== top && typeof el.animate === "function") {
        el.animate(
          [{ transform: `translateY(${prev - top}px)` }, { transform: "translateY(0px)" }],
          { duration: 200, easing: "ease" },
        );
      }
      prevTops.current.set(id, top);
    }
  }, [orderedIds]);
  return (
    <nav aria-label="メイン">
      <div className="brand">
        <div className="logo-mark" aria-hidden="true">
          <span />
          <span />
          <span />
          <span />
        </div>
        <span className="brand-name">Quartetto</span>
        <button
          type="button"
          className="icon-button"
          aria-label="検索"
          data-search-open
          style={{ width: 32, height: 32, color: "var(--muted)" }}
        >
          <Search size={18} />
        </button>
      </div>
      <a
        className={`nav-item${route.kind === "conductor" ? " is-active" : ""}`}
        data-nav="conductor"
        href="#/conductor"
        aria-current={route.kind === "conductor" ? "page" : undefined}
      >
        <MessageSquare size={18} />
        <span style={{ flex: 1 }}>Conductor</span>
        {vm.counts.waiting > 0 ? (
          <span className="count-badge" aria-label={`あなた待ち ${vm.counts.waiting} 件`}>
            {vm.counts.waiting}
          </span>
        ) : null}
      </a>
      <a
        className={`nav-item${route.kind === "artifacts" ? " is-active" : ""}`}
        data-nav="artifacts"
        href="#/artifacts"
        aria-current={route.kind === "artifacts" ? "page" : undefined}
      >
        <Package size={18} />
        <span style={{ flex: 1 }}>成果物</span>
      </a>
      <p className="nav-label">プロジェクト</p>
      {displayProjects.map((p) => {
        const active =
          (route.kind === "project" && route.projectId === p.id) ||
          (route.kind === "project-none" && p.id === null);
        const name = p.id === null ? "未分類" : p.name;
        const repo =
          p.id === null
            ? null
            : ((snapshot.projects ?? []).find((pr) => pr.id === p.id)?.repo ?? null);
        const items = projectMenuItems({ id: p.id, name, href: p.href, repo });
        // FIX-66: 先頭と末尾では出さない「上へ」「下へ」をメニューへ足す
        const orderIndex = p.id === null ? -1 : visibleIds.indexOf(p.id);
        if (p.id !== null && orderIndex >= 0) {
          const reorderItems: CtxMenuItem[] = [];
          if (orderIndex > 0) {
            reorderItems.push({
              label: "上へ",
              icon: <ArrowUp size={18} />,
              onSelect: () => moveProject(p.id as string, -1),
            });
          }
          if (orderIndex < visibleIds.length - 1) {
            reorderItems.push({
              label: "下へ",
              icon: <ArrowDown size={18} />,
              onSelect: () => moveProject(p.id as string, 1),
            });
          }
          if (reorderItems.length > 0) items.splice(1, 0, ...reorderItems);
          items.push({
            label: "一覧から隠す",
            icon: <EyeOff size={18} />,
            separatorBefore: true,
            onSelect: () => hideProject(p.id as string, name),
          });
        }
        return (
          <React.Fragment key={p.href}>
            {p.id !== null && showLineAt(orderIndex) ? (
              <div className="nav-drop-line" aria-hidden="true" />
            ) : null}
            <CtxTarget label="プロジェクトのメニュー" excerpt={name} items={items}>
              <a
                className={`nav-item thin${active ? " is-active" : ""}${dragId === p.id && p.id !== null ? " is-dragging" : ""}`}
                data-nav="project"
                data-project-row={p.id ?? undefined}
                href={p.href}
                draggable={p.id !== null}
                ref={(el) => {
                  if (el && p.id !== null) rowEls.current.set(p.id, el);
                }}
                onDragStart={(e) => {
                  if (p.id === null) return;
                  setDragId(p.id);
                  setDropIndex(null);
                  e.dataTransfer?.setData("text/plain", p.id);
                  if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
                }}
                onDragEnd={() => {
                  setDragId(null);
                  setDropIndex(null);
                }}
                onDragOver={(e) => {
                  if (dragId === null || p.id === null || orderIndex < 0) return;
                  e.preventDefault();
                  const rect = e.currentTarget.getBoundingClientRect();
                  const after = e.clientY > rect.top + rect.height / 2;
                  setDropIndex(after ? orderIndex + 1 : orderIndex);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  commitDrop();
                }}
              >
                {p.id === null ? (
                  <span className="lead">
                    <Inbox size={18} />
                  </span>
                ) : (
                  <ProjectMark project={{ id: p.id, emoji: p.emoji }} />
                )}
                <span
                  style={{
                    flex: 1,
                    minWidth: 0,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {name}
                </span>
                {p.taskCount > 0 ? <span className="count-num">{p.taskCount}</span> : null}
                <NavMoreButton items={items} label="プロジェクトのメニュー" />
              </a>
            </CtxTarget>
          </React.Fragment>
        );
      })}
      {showLineAt(visibleIds.length) ? <div className="nav-drop-line" aria-hidden="true" /> : null}
      {hiddenProjects.length > 0 ? (
        <button
          type="button"
          className="nav-item thin nav-hidden-toggle"
          aria-expanded={hiddenOpen}
          onClick={toggleHiddenOpen}
        >
          <span className="lead">
            <EyeOff size={18} />
          </span>
          <span style={{ flex: 1 }}>隠したプロジェクト {hiddenProjects.length}</span>
          {hiddenOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        </button>
      ) : null}
      {hiddenOpen
        ? hiddenProjects.map((p) => {
            const id = p.id as string;
            const active = route.kind === "project" && route.projectId === id;
            const repo = (snapshot.projects ?? []).find((pr) => pr.id === id)?.repo ?? null;
            const items = projectMenuItems({ id, name: p.name, href: p.href, repo });
            items.push({
              label: "一覧に戻す",
              icon: <Eye size={18} />,
              separatorBefore: true,
              onSelect: () => setProjectHidden(id, false),
            });
            return (
              <CtxTarget key={p.href} label="プロジェクトのメニュー" excerpt={p.name} items={items}>
                <a
                  className={`nav-item thin is-hidden-project${active ? " is-active" : ""}`}
                  data-nav="project"
                  data-project-row={id}
                  data-hidden-project="true"
                  href={p.href}
                >
                  <ProjectMark project={{ id, emoji: p.emoji }} />
                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {p.name}
                  </span>
                  {p.taskCount > 0 ? <span className="count-num">{p.taskCount}</span> : null}
                  <NavMoreButton items={items} label="プロジェクトのメニュー" />
                </a>
              </CtxTarget>
            );
          })
        : null}
      {saveError ? <output className="nav-save-error">保存できませんでした</output> : null}
      <div style={{ height: 12 }} />
      <a
        className={`nav-item nav-item-resources${
          route.kind === "resources" ||
          route.kind === "resource" ||
          route.kind === "agent" ||
          route.kind === "host"
            ? " is-active"
            : ""
        }`}
        data-nav="resources"
        href="#/resources"
        style={{ fontWeight: 500 }}
      >
        <span className="nav-item-row">
          <Server size={18} />
          <span style={{ flex: 1 }}>リソース</span>
          {activeLeaseCount > 0 ? (
            <span style={{ fontSize: 12, fontWeight: 400, color: "var(--muted)" }}>
              {activeLeaseCount} 件作業中
            </span>
          ) : null}
        </span>
        <output
          className="exec-chips"
          aria-label={hosts.map((h) => `${h.name} ${hostStateOf(h).label}`).join("、")}
        >
          {hosts.map((host) => {
            const chipState = hostStateOf(host);
            return (
              <span
                key={host.id}
                className="exec-state-chip"
                data-host-chip={host.id}
                title={`${host.name}：${chipState.label}`}
              >
                <span
                  className="status-dot"
                  style={{ width: 6, height: 6, background: chipState.color }}
                />
                {host.name}
              </span>
            );
          })}
        </output>
      </a>
      <a
        className={`nav-item${route.kind === "memory" ? " is-active" : ""}`}
        data-nav="memory"
        href="#/memory"
        aria-current={route.kind === "memory" ? "page" : undefined}
      >
        <BookOpen size={18} strokeWidth={1.8} />
        <span style={{ flex: 1 }}>記憶</span>
        {(snapshot.memory_review_count ?? 0) > 0 ? (
          <span className="nav-memory-count">{snapshot.memory_review_count}</span>
        ) : null}
      </a>
      <a
        className={`nav-item${route.kind === "agenda" ? " is-active" : ""}`}
        data-nav="agenda"
        href="#/agenda"
        aria-current={route.kind === "agenda" ? "page" : undefined}
      >
        <ClipboardList size={18} strokeWidth={1.8} />
        <span style={{ flex: 1 }}>控え</span>
        {(snapshot.agenda_open_count ?? 0) > 0 ? (
          <span className="count-num">{snapshot.agenda_open_count}</span>
        ) : null}
      </a>
      <SidebarClaudeUsage snapshot={snapshot} now={now} />
    </nav>
  );
}

function screenName(snapshot: ConsoleSnapshot, route: ConsoleRoute): string {
  switch (route.kind) {
    case "conductor":
      return "Conductor";
    case "project": {
      const found = (snapshot.projects ?? []).find((p) => p.id === route.projectId);
      return found ? projectDisplayName(found) : "プロジェクト";
    }
    case "project-none":
      return "未分類";
    case "task":
      return "タスク";
    case "resources":
    case "agent":
    case "host":
      return "リソース";
    case "resource":
      return (snapshot.executors ?? []).find((e) => e.id === route.executorId)?.name ?? "リソース";
    case "memory":
      return "記憶";
    case "agenda":
      return "控え";
    case "artifacts":
      return "成果物";
  }
}

function ConductorChip({
  snapshot,
  now,
  power,
}: {
  snapshot: ConsoleSnapshot;
  now: Date;
  power: ConductorPowerView;
}) {
  const conductor = snapshot.conductor ?? null;
  if (!conductor) return null;
  if (power.kind === "stopping" || power.kind === "starting") {
    return (
      <span className="chip chip-gray">
        <LoaderCircle size={14} className="spin" />
        {power.kind === "stopping" ? "終了しています" : "起動しています"}
      </span>
    );
  }
  if (power.kind === "stopped") {
    return (
      <span className="chip chip-gray">
        <span className="dot" style={{ background: "var(--faint)" }} />
        {`終了中 · ${formatHm(power.at)} にあなたが終了`}
      </span>
    );
  }
  const limitUntil = conductorUsageLimitUntil(conductor, now);
  if (limitUntil) {
    return (
      <span className="chip chip-amber">
        <span className="dot" />
        {`上限で止まっている（${formatHm(limitUntil)} まで）`}
      </span>
    );
  }
  if (power.kind === "stale") {
    return (
      <span className="chip chip-red">
        <span className="dot" />
        止まっている
        {power.since ? ` · ${formatHm(power.since)} から` : ""}
      </span>
    );
  }
  if (conductor.state === "working") {
    return (
      <span className="chip chip-green">
        <span className="dot" />
        作業中
        {conductor.turn_started_at ? ` · ${formatHm(conductor.turn_started_at)} から` : ""}
      </span>
    );
  }
  return (
    <span className="chip chip-gray">
      <span className="dot" />
      待機中
      {conductor.turn_completed_at ? ` · 最後の返事 ${formatHm(conductor.turn_completed_at)}` : ""}
    </span>
  );
}

/** 見出し行の起動・終了のボタン (ConductorPower.dc.html)。phone はスマホの見出しの 44px のアイコンボタン */
function ConductorPowerButton({
  power,
  phone,
  onPower,
}: {
  power: ConductorPowerView;
  phone: boolean;
  onPower?: (action: ConductorPowerAction) => void;
}) {
  const busy = power.kind === "stopping" || power.kind === "starting";
  const start = power.kind !== "running" && power.kind !== "stopping";
  const label =
    power.kind === "stopping"
      ? "終了しています"
      : power.kind === "starting"
        ? "起動しています"
        : start
          ? "起動"
          : "終了";
  const icon = busy ? (
    <LoaderCircle size={14} strokeWidth={2.4} className="spin" />
  ) : start ? (
    <Play size={16} strokeWidth={2} />
  ) : (
    <Power size={16} strokeWidth={2} />
  );
  const tone = start ? " is-start" : "";
  const onClick = busy ? undefined : () => onPower?.(start ? "start" : "stop");
  if (phone) {
    return (
      <button
        type="button"
        className={`icon-button power-icon${tone}`}
        aria-label={busy ? label : `Conductor を${label}`}
        aria-disabled={busy || undefined}
        onClick={onClick}
      >
        <span className="power-icon-face">{icon}</span>
      </button>
    );
  }
  return (
    <button
      type="button"
      className={`power-button${tone}`}
      aria-disabled={busy || undefined}
      onClick={onClick}
    >
      {icon}
      {label}
    </button>
  );
}

function powerStatusDot(power: ConductorPowerView, conductor: ConductorState, now: Date): string {
  if (power.kind === "stopped") return "var(--faint)";
  if (conductorUsageLimitUntil(conductor, now)) return "var(--amber)";
  if (power.kind === "stale") return "var(--red)";
  return conductor.state === "working" ? "var(--green)" : "var(--faint)";
}

/** 画面全体 (手本の形)。帯は置かない */

/** 検索で一致した部分を太字にする (Search.dc.html) */
function Highlight({ text, query }: { text: string; query: string }) {
  return (
    <>
      {matchSegments(text, query).map((segment, i) =>
        segment.hit ? (
          <strong key={`${i}-${segment.text}`} style={{ fontWeight: 600 }}>
            {segment.text}
          </strong>
        ) : (
          <React.Fragment key={`${i}-${segment.text}`}>{segment.text}</React.Fragment>
        ),
      )}
    </>
  );
}

function SearchStatusChip({ status }: { status: string }) {
  const tone = statusTone(status);
  const chipClass =
    tone === "blue"
      ? "chip-blue"
      : tone === "amber"
        ? "chip-amber"
        : tone === "violet"
          ? ""
          : tone === "green"
            ? "chip-green"
            : tone === "red"
              ? "chip-red"
              : "chip-gray";
  const style =
    tone === "violet" ? { background: "var(--violet-bg)", color: "var(--violet)" } : undefined;
  return (
    <span className={`chip chip-xs ${chipClass}`} style={style}>
      {taskStatusLabel(status)}
    </span>
  );
}

/** 検索のコマンドパレット (Search.dc.html)。⌘K・Ctrl+K・検索ボタンで開く */
function SearchPalette({
  snapshot,
  open,
  onOpenChange,
  onSearchTasks,
}: {
  snapshot: ConsoleSnapshot;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSearchTasks?: (q: string) => Promise<ConsoleTaskItem[]>;
}) {
  const [query, setQuery] = React.useState("");
  const [remote, setRemote] = React.useState<ConsoleTaskItem[] | null>(null);
  React.useEffect(() => {
    if (!open) {
      setQuery("");
      setRemote(null);
    }
  }, [open]);
  // タスクは入力から 150ms 待ってから Hub に探しに行く
  React.useEffect(() => {
    const q = query.trim();
    if (!open || !q || !onSearchTasks) {
      setRemote(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      onSearchTasks(q)
        .then((items) => {
          if (!cancelled) setRemote(items);
        })
        .catch(() => {
          if (!cancelled) setRemote(null);
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, open, onSearchTasks]);
  const q = query.trim();
  const tasks = (
    q === ""
      ? snapshot.tasks.slice(0, 8)
      : (remote ??
        snapshot.tasks.filter((t) => includesQuery(t.title, q) || includesQuery(taskLabel(t), q)))
  ).slice(0, 20);
  const projects = projectsInOrder(snapshot.projects ?? []).filter(
    (p) => includesQuery(p.name, q) || includesQuery(projectDisplayName(p), q),
  );
  const executors = (snapshot.executors ?? []).filter(
    (e) => includesQuery(e.name, q) || includesQuery(kindLabel(e.kind), q),
  );
  const navItems = [
    { hash: "#/conductor", label: "Conductor との会話", icon: <MessageSquare size={16} /> },
    { hash: "#/resources", label: "すべての実行先", icon: <Server size={16} /> },
  ].filter((n) => includesQuery(n.label, q));
  const go = (hash: string) => {
    window.location.hash = hash;
    onOpenChange(false);
  };
  const projectName = (id: string | null) => {
    if (!id) return "未分類";
    const found = (snapshot.projects ?? []).find((p) => p.id === id);
    return found ? projectDisplayName(found) : id;
  };
  const projectOf = (id: string | null) =>
    id ? (snapshot.projects ?? []).find((p) => p.id === id) : undefined;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        <DialogOverlay className="search-overlay" />
        <DialogContentPrimitive className="search-content" aria-label="検索">
          <DialogTitle className="sr-only">検索</DialogTitle>
          <Command shouldFilter={false} className="search-command" label="検索">
            <div className="search-input-row">
              <CommandInput
                placeholder="タスク・プロジェクト・実行先を探す"
                value={query}
                onValueChange={setQuery}
                autoFocus
              />
              <span className="esc-chip" aria-hidden="true">
                esc
              </span>
            </div>
            <CommandList className="search-list">
              <CommandEmpty className="search-empty">
                <SearchX size={20} aria-hidden="true" />
                見つかりません
              </CommandEmpty>
              {tasks.length > 0 ? (
                <CommandGroup heading="タスク" className="search-group">
                  {tasks.map((task) => (
                    <CommandItem
                      key={task.id}
                      value={`task:${task.id}`}
                      className="search-item"
                      onSelect={() => go(`#/tasks/${task.id}`)}
                    >
                      <span className={`status-circle tone-${statusTone(task.status)}`}>
                        {statusIcon(task.status)}
                      </span>
                      <span className="search-item-main">
                        <span className="search-item-title">
                          <Highlight text={task.title} query={q} />
                        </span>
                        <span className="search-item-sub">
                          <ProjectMark
                            project={projectOf(task.project_id)}
                            seed={task.project_id ?? ""}
                          />
                          {projectName(task.project_id)} · {taskLabel(task)}
                        </span>
                      </span>
                      <SearchStatusChip status={task.status} />
                      <CornerDownLeft size={16} className="enter-hint" aria-hidden="true" />
                    </CommandItem>
                  ))}
                </CommandGroup>
              ) : null}
              {projects.length > 0 ? (
                <CommandGroup heading="プロジェクト" className="search-group">
                  {projects.map((project) => {
                    const count = snapshot.tasks.filter((t) => t.project_id === project.id).length;
                    return (
                      <CommandItem
                        key={project.id}
                        value={`project:${project.id}`}
                        className="search-item"
                        onSelect={() => go(`#/projects/${project.id}`)}
                      >
                        <span className="search-avatar" aria-hidden="true">
                          <ProjectMark project={project} />
                        </span>
                        <span className="search-item-main">
                          <span className="search-item-title">
                            <Highlight text={projectDisplayName(project)} query={q} />
                          </span>
                          <span className="search-item-sub">
                            {count > 0 ? `${count} 件のタスク` : "タスクはありません"}
                          </span>
                        </span>
                        <CornerDownLeft size={16} className="enter-hint" aria-hidden="true" />
                      </CommandItem>
                    );
                  })}
                </CommandGroup>
              ) : null}
              {executors.length > 0 ? (
                <CommandGroup heading="実行先" className="search-group">
                  {executors.map((executor) => (
                    <CommandItem
                      key={executor.id}
                      value={`executor:${executor.id}`}
                      className="search-item"
                      onSelect={() => go(`#/resources/${executor.id}`)}
                    >
                      <AgentAvatar
                        kind={executor.kind}
                        name={executor.name}
                        className="search-avatar"
                        size={16}
                      />
                      <span className="search-item-main">
                        <span className="search-item-title">
                          <Highlight text={executor.name} query={q} />
                        </span>
                        <span className="search-item-sub">
                          {kindLabel(executor.kind)} ·{" "}
                          {executor.agent_connected === null
                            ? "待機"
                            : executor.agent_connected
                              ? "接続中"
                              : "切断"}
                        </span>
                      </span>
                      <CornerDownLeft size={16} className="enter-hint" aria-hidden="true" />
                    </CommandItem>
                  ))}
                </CommandGroup>
              ) : null}
              {navItems.length > 0 ? (
                <CommandGroup heading="移動" className="search-group">
                  {navItems.map((item) => (
                    <CommandItem
                      key={item.hash}
                      value={`nav:${item.hash}`}
                      className="search-item"
                      onSelect={() => go(item.hash)}
                    >
                      <span className="search-avatar" aria-hidden="true">
                        {item.icon}
                      </span>
                      <span className="search-item-main">
                        <span className="search-item-title">
                          <Highlight text={item.label} query={q} />
                        </span>
                      </span>
                      <CornerDownLeft size={16} className="enter-hint" aria-hidden="true" />
                    </CommandItem>
                  ))}
                </CommandGroup>
              ) : null}
            </CommandList>
            <div className="search-footer" aria-hidden="true">
              <span className="search-hint">
                <span className="kbd">↑↓</span>選ぶ
              </span>
              <span className="search-hint">
                <span className="kbd">Enter</span>開く
              </span>
              <span style={{ flex: 1 }} />
              <span className="search-hint">
                <span className="kbd">⌘K</span>開閉
              </span>
            </div>
          </Command>
        </DialogContentPrimitive>
      </DialogPortal>
    </Dialog>
  );
}

/** FIX-58: 目印の絵文字の候補 (24個、手本 Project.dc.html の値) */
export const PROJECT_EMOJI_CANDIDATES = [
  "🎮",
  "🧪",
  "🌱",
  "🎨",
  "🎻",
  "🛠️",
  "🚀",
  "📦",
  "🎲",
  "🧩",
  "🏰",
  "👻",
  "🔦",
  "🎯",
  "🐉",
  "🦉",
  "📚",
  "🎵",
  "⚙️",
  "🧱",
  "🛰️",
  "🌙",
  "🌸",
  "🔬",
];

/** 文字列の先頭の書記素 (絵文字) を1つだけ取り出す */
export function firstGrapheme(text: string): string {
  const t = text.trim();
  if (!t) return "";
  if (typeof Intl !== "undefined" && "Segmenter" in Intl) {
    const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    for (const part of segmenter.segment(t)) return part.segment;
    return "";
  }
  return [...t][0] ?? "";
}

/** FIX-58: プロジェクトの名前と目印を変える画面。保存の送信は client が data-* から行う */
export function ProjectLabelDialog({
  project,
  onClose,
}: {
  project: ConsoleProjectItem;
  onClose: () => void;
}) {
  const [name, setName] = React.useState(project.display_name ?? "");
  const [emoji, setEmoji] = React.useState(project.emoji ?? "");
  const [custom, setCustom] = React.useState("");
  const nameRef = React.useRef<HTMLInputElement>(null);
  const saveRef = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    nameRef.current?.focus();
    nameRef.current?.select();
  }, []);
  const doSave = () => {
    showToast("保存しました");
    onClose();
  };
  const onEnter = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      saveRef.current?.click();
    }
  };
  return (
    <div className="project-label-wrap">
      <button type="button" className="ctx-backdrop" aria-label="閉じる" onClick={onClose} />
      <div
        className="project-label-dialog"
        // biome-ignore lint/a11y/useSemanticElements: ダイアログは div で組み、Esc はここで受ける
        role="dialog"
        aria-modal="true"
        aria-label="名前と目印"
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          }
        }}
      >
        <div className="ctx-grab pl-grab" aria-hidden="true" />
        <div className="pl-head">
          <ProjectTileMark projectId={project.id} emoji={emoji} />
          <div className="pl-head-main">
            <div className="pl-title">名前と目印</div>
            <div className="pl-sub">
              id {project.id}
              {project.repo ? ` · リポジトリ ${project.repo}` : ""}（どちらも変わりません）
            </div>
          </div>
        </div>
        <label className="pl-field">
          <span className="pl-label">表示名</span>
          <input
            ref={nameRef}
            className="pl-input"
            data-project-label-name
            value={name}
            maxLength={40}
            placeholder={project.name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={onEnter}
          />
        </label>
        <div className="pl-field">
          <div className="pl-label-row">
            <span className="pl-label">目印</span>
            <span className="pl-hint">ほかの絵文字は下の欄に入れる</span>
          </div>
          <div className="pl-grid" role="radiogroup" aria-label="目印の絵文字">
            {PROJECT_EMOJI_CANDIDATES.map((candidate) => (
              <button
                type="button"
                key={candidate}
                // biome-ignore lint/a11y/useSemanticElements: 絵文字の候補は button で組む
                role="radio"
                aria-checked={emoji === candidate}
                className={`pl-emoji${emoji === candidate ? " selected" : ""}`}
                data-emoji-option={candidate}
                onClick={() => {
                  setEmoji(candidate);
                  setCustom("");
                }}
              >
                {candidate}
              </button>
            ))}
          </div>
          <div className="pl-custom-row">
            <input
              className="pl-input pl-custom"
              data-project-label-custom
              placeholder="絵文字を1つ入れる"
              value={custom}
              onChange={(e) => {
                const g = firstGrapheme(e.target.value);
                setCustom(g);
                if (g) setEmoji(g);
              }}
              onKeyDown={onEnter}
            />
            <button
              type="button"
              className="pl-clear"
              onClick={() => {
                setEmoji("");
                setCustom("");
              }}
            >
              目印を外す
            </button>
          </div>
        </div>
        <div className="pl-actions">
          <span className="spacer" />
          <button type="button" className="pl-cancel" onClick={onClose}>
            やめる
          </button>
          <button
            ref={saveRef}
            type="button"
            className="pl-save"
            data-project-label-save={project.id}
            data-emoji={emoji}
            data-name={name}
            onClick={doSave}
          >
            保存
          </button>
        </div>
      </div>
    </div>
  );
}

export function AppView(props: AppProps) {
  const { snapshot, now } = props;
  const route = resolveRoute(props.route);
  // スマホでは左右のスワイプでもサイドバーと作業パネルを開け閉めできる (記憶の画面も同じ AppView の中)
  // 記憶の画面には作業パネルのボタンが無いので、左スワイプでは何も開かない
  // 作業パネルのタブはここで持ち、パネル内スワイプでのタブ移動とボタンでの切り替えで共有する
  const [panelTab, setPanelTab] = React.useState<PanelTab>("waiting");
  useSidebarSwipe({
    sidebarOpen: props.sidebarOpen ?? false,
    onSidebarOpenChange: props.onSidebarOpenChange,
    panelOpen: props.panelOpen ?? false,
    onPanelOpenChange: props.onPanelOpenChange,
    panelAvailable:
      props.onPanelOpenChange !== undefined &&
      route.kind !== "memory" &&
      route.kind !== "agenda" &&
      route.kind !== "artifacts",
    panelTab,
    onPanelTabChange: setPanelTab,
  });
  const vm = buildViewModel(snapshot, now);
  const conductor = snapshot.conductor ?? null;
  const power = conductorPowerView(conductor, props.powerPending ?? null, now);
  // スマホではあなた待ち (判断と作業) を下から出る1枚で扱う (Waiting.dc.html)
  const [waitingOpen, setWaitingOpen] = React.useState(false);
  // FIX-58: 「名前と目印を変える」画面 (メニューと見出しの鉛筆から CustomEvent で開く)
  const [labelProjectId, setLabelProjectId] = React.useState<string | null>(null);
  React.useEffect(() => {
    const onLabel = (e: Event) => setLabelProjectId((e as CustomEvent<string>).detail);
    window.addEventListener("qt-project-label", onLabel);
    return () => window.removeEventListener("qt-project-label", onLabel);
  }, []);
  const labelProject = labelProjectId
    ? (snapshot.projects ?? []).find((p) => p.id === labelProjectId)
    : undefined;
  // FIX-56: 判断の進み具合は AppView で持ち、パネルとシートの DecisionStack で共有する
  const decisionSession = useDecisionSession(vm.questions);
  // 画面遷移のたびに中央カラムを作り直し、入場のアニメーション (CN-28 (5)) を
  // 同じ画面のまま対象だけ変わる遷移 (タスク A → B など) でも必ず走らせる
  const routeKey =
    route.kind === "task"
      ? `task:${route.taskId}`
      : route.kind === "project"
        ? `project:${route.projectId}`
        : route.kind === "resource"
          ? `resource:${route.executorId}`
          : route.kind === "agent"
            ? `agent:${route.agentId}`
            : route.kind === "host"
              ? `host:${route.hostId}`
              : route.kind;
  return (
    <CtxMenuHost>
      <ImageViewerHost />
      <div className="app-shell">
        <div className={`mobile-header${route.kind === "memory" ? " is-hidden" : ""}`}>
          <button type="button" className="icon-button" data-hamburger aria-label="メニューを開く">
            <Menu size={20} />
          </button>
          <div className="mh-center">
            <span className="mh-name">{screenName(snapshot, route)}</span>
            {route.kind === "conductor" && conductor ? (
              <span className="mh-status">
                {power.kind === "stopping" || power.kind === "starting" ? (
                  <LoaderCircle size={14} strokeWidth={2.4} className="spin" />
                ) : (
                  <span
                    className="status-dot"
                    style={{
                      width: 6,
                      height: 6,
                      background: powerStatusDot(power, conductor, now),
                    }}
                  />
                )}
                {power.kind === "stopping"
                  ? "終了しています"
                  : power.kind === "starting"
                    ? "起動しています"
                    : power.kind === "stopped"
                      ? `終了中 · ${formatHm(power.at)}`
                      : conductorUsageLimitUntil(conductor, now)
                        ? `上限で止まっている（${formatHm(conductorUsageLimitUntil(conductor, now) as string)} まで）`
                        : power.kind === "stale"
                          ? `止まっている${power.since ? ` · ${formatHm(power.since)} から` : ""}`
                          : conductor.state === "working"
                            ? "作業中"
                            : "待機中"}
              </span>
            ) : null}
          </div>
          {route.kind === "conductor" && conductor ? (
            <ConductorPowerButton power={power} phone onPower={props.onConductorPower} />
          ) : null}
          {route.kind === "artifacts" || route.kind === "agenda" ? (
            <span className="mh-spacer" aria-hidden="true" />
          ) : (
            <button
              type="button"
              className="icon-button"
              data-panel-toggle
              aria-label="作業パネルを開く"
            >
              <PanelRight size={20} />
              {vm.counts.waiting > 0 ? <span className="header-dot" /> : null}
            </button>
          )}
        </div>
        <div className="columns">
          <aside className="sidebar" data-sidebar>
            <SidebarContent snapshot={snapshot} now={now} route={route} />
          </aside>
          <Sheet open={props.sidebarOpen ?? false} onOpenChange={props.onSidebarOpenChange}>
            <SheetContent
              side="left"
              className="sidebar-sheet overflow-y-auto"
              onInteractOutside={keepSheetForCtxMenu}
            >
              {/* FIX-61 (6): 見出しの行はブランド行と重複するので画面には出さない */}
              <SheetTitle className="sr-only">メニュー</SheetTitle>
              <SidebarContent snapshot={snapshot} now={now} route={route} />
            </SheetContent>
          </Sheet>
          <main className="center" data-drop-zone key={routeKey}>
            {props.dropActive ? (
              <div className="drop-overlay" aria-hidden="true">
                <ImagePlus size={28} />
                <span>ここに落として画像を添付</span>
              </div>
            ) : null}
            {route.kind === "memory" ||
            route.kind === "agenda" ||
            route.kind === "artifacts" ? null : (
              <header className="center-header">
                <h1 className="screen-title">{screenName(snapshot, route)}</h1>
                {route.kind === "conductor" ? (
                  <ConductorChip snapshot={snapshot} now={now} power={power} />
                ) : null}
                <span className="spacer" />
                {route.kind === "conductor" && conductor ? (
                  <ConductorPowerButton
                    power={power}
                    phone={false}
                    onPower={props.onConductorPower}
                  />
                ) : null}
                <button
                  type="button"
                  className="icon-button surface"
                  data-panel-toggle
                  aria-label="作業パネルを閉じる"
                >
                  <PanelRight size={18} />
                </button>
              </header>
            )}
            {route.kind === "conductor" && props.powerFailure ? (
              <output className="power-failed is-failed">{props.powerFailure}</output>
            ) : null}
            {route.kind === "agenda" ? (
              <AgendaView
                openCount={snapshot.agenda_open_count}
                now={now}
                onLoad={props.onLoadAgenda ?? loadNoAgenda}
              />
            ) : route.kind === "artifacts" ? (
              <ArtifactsView
                projects={snapshot.projects ?? []}
                now={now}
                onLoad={props.onLoadArtifacts ?? loadNoArtifacts}
              />
            ) : route.kind === "memory" ? (
              <MemoryView
                projects={snapshot.projects ?? []}
                reviewCount={snapshot.memory_review_count ?? 0}
                onLoad={props.onLoadMemory ?? (async () => ({ memories: [], reviews: [] }))}
                onAnswer={props.onAnswerMemoryReview ?? (async () => undefined)}
                onInstruction={props.onMemoryInstruction ?? (async () => undefined)}
                onAdd={props.onAddMemory ?? (async () => undefined)}
                onDelete={props.onDeleteMemory ?? (async () => undefined)}
                onDreamingRun={props.onDreamingRun ?? (async () => undefined)}
              />
            ) : route.kind === "conductor" ? (
              <Conversation
                snapshot={snapshot}
                now={now}
                local={props.local}
                composerKey={props.composerKey}
                pendingAttachments={props.pendingAttachments}
                onOpenWaiting={() => setWaitingOpen(true)}
                onLoadOlder={props.onLoadOlderConversation}
                messageId={route.messageId}
              />
            ) : route.kind === "project" ? (
              <ProjectView
                snapshot={snapshot}
                now={now}
                projectId={route.projectId}
                onLoadFinishedTasks={props.onLoadFinishedTasks}
                onLoadFinishedTasksCount={props.onLoadFinishedTasksCount}
                finishedTasks={props.finishedTasks}
                onCancelTask={props.onCancelTask}
              />
            ) : route.kind === "project-none" ? (
              <ProjectView
                snapshot={snapshot}
                now={now}
                projectId={null}
                onLoadFinishedTasks={props.onLoadFinishedTasks}
                onLoadFinishedTasksCount={props.onLoadFinishedTasksCount}
                finishedTasks={props.finishedTasks}
                onCancelTask={props.onCancelTask}
              />
            ) : route.kind === "task" ? (
              props.detailLoading && !props.taskDetail ? (
                <TaskSkeleton />
              ) : props.taskDetail ? (
                <TaskDetailView detail={props.taskDetail} snapshot={snapshot} now={now} />
              ) : (
                (() => {
                  const task = snapshot.tasks.find((t) => t.id === route.taskId);
                  return task ? (
                    <TaskDetailView
                      snapshot={snapshot}
                      now={now}
                      detail={{
                        task,
                        leases: snapshot.leases.filter((l) => l.task_id === task.id),
                        artifacts: [],
                        events: snapshot.events.filter((e) => e.task_id === task.id),
                      }}
                    />
                  ) : (
                    <section className="p-3">
                      <h2 className="t-heading">タスク</h2>
                      <p className="empty">タスクが見つかりません</p>
                    </section>
                  );
                })()
              )
            ) : route.kind === "resources" ? (
              <ResourcesView snapshot={snapshot} now={now} />
            ) : route.kind === "agent" ? (
              props.detailLoading && !props.agentDetail ? (
                <ResourceSkeleton />
              ) : props.agentDetail ? (
                <AgentDetailView detail={props.agentDetail} snapshot={snapshot} now={now} />
              ) : (
                (() => {
                  const agent = (snapshot.agents ?? []).find((a) => a.id === route.agentId);
                  if (!agent)
                    return (
                      <section className="p-3">
                        <h2 className="t-heading">リソース</h2>
                        <p className="empty">エージェントが見つかりません</p>
                      </section>
                    );
                  const leases = snapshot.leases.filter(
                    (l) => l.agent_id === agent.id && l.status === "active",
                  );
                  return (
                    <AgentDetailView
                      snapshot={snapshot}
                      now={now}
                      detail={{
                        agent,
                        leases,
                        events: snapshot.events
                          .filter((e) => leases.some((l) => l.id === e.lease_id))
                          .map((e) => ({
                            ...e,
                            task_title:
                              snapshot.tasks.find((t) => t.id === e.task_id)?.title ?? null,
                            agent_id: agent.id,
                            host_id: leases.find((l) => l.id === e.lease_id)?.host_id ?? null,
                            executor_id:
                              leases.find((l) => l.id === e.lease_id)?.executor_id ?? null,
                          })),
                      }}
                    />
                  );
                })()
              )
            ) : route.kind === "host" ? (
              props.detailLoading && !props.hostDetail ? (
                <ResourceSkeleton />
              ) : props.hostDetail ? (
                <HostDetailView detail={props.hostDetail} snapshot={snapshot} now={now} />
              ) : (
                (() => {
                  const host = (snapshot.hosts ?? []).find((h) => h.id === route.hostId);
                  if (!host)
                    return (
                      <section className="p-3">
                        <h2 className="t-heading">リソース</h2>
                        <p className="empty">台が見つかりません</p>
                      </section>
                    );
                  const leases = snapshot.leases.filter(
                    (l) => l.host_id === host.id && l.status === "active",
                  );
                  return (
                    <HostDetailView
                      snapshot={snapshot}
                      now={now}
                      detail={{
                        host,
                        leases,
                        events: snapshot.events
                          .filter((e) => leases.some((l) => l.id === e.lease_id))
                          .map((e) => ({
                            ...e,
                            task_title:
                              snapshot.tasks.find((t) => t.id === e.task_id)?.title ?? null,
                            agent_id: leases.find((l) => l.id === e.lease_id)?.agent_id ?? null,
                            host_id: host.id,
                            executor_id:
                              leases.find((l) => l.id === e.lease_id)?.executor_id ?? null,
                          })),
                      }}
                    />
                  );
                })()
              )
            ) : props.detailLoading && !props.executorDetail ? (
              <ResourceSkeleton />
            ) : props.executorDetail ? (
              <ExecutorDetailView detail={props.executorDetail} snapshot={snapshot} now={now} />
            ) : (
              (() => {
                const executor = (snapshot.executors ?? []).find((e) => e.id === route.executorId);
                return executor ? (
                  <ExecutorDetailView
                    snapshot={snapshot}
                    now={now}
                    detail={{
                      executor,
                      leases: snapshot.leases.filter((l) => l.executor_id === executor.id),
                      events: snapshot.events.filter((e) =>
                        snapshot.leases.some((l) => l.id === e.lease_id),
                      ),
                    }}
                  />
                ) : (
                  <section className="p-3">
                    <h2 className="t-heading">リソース</h2>
                    <p className="empty">実行先が見つかりません</p>
                  </section>
                );
              })()
            )}
          </main>
          {/* 右パネルは畳むときも外さず、幅と透明度の遷移で開閉する (is-closed) */}
          {route.kind === "conductor" ? (
            <aside
              className={`right-panel${props.panelHidden ? " is-closed" : ""}`}
              data-panel
              aria-hidden={props.panelHidden || undefined}
            >
              <RightPanelContent
                snapshot={snapshot}
                now={now}
                decisionSession={decisionSession}
                tab={panelTab}
                onTabChange={setPanelTab}
              />
            </aside>
          ) : null}
          <Sheet open={props.panelOpen ?? false} onOpenChange={props.onPanelOpenChange}>
            <SheetContent
              side="right"
              className="panel-sheet overflow-y-auto"
              onInteractOutside={keepSheetForCtxMenu}
            >
              <SheetTitle className="sr-only">作業パネル</SheetTitle>
              <RightPanelContent
                snapshot={snapshot}
                now={now}
                decisionSession={decisionSession}
                inSheet
                tab={panelTab}
                onTabChange={setPanelTab}
              />
            </SheetContent>
          </Sheet>
          <SearchPalette
            snapshot={snapshot}
            open={props.searchOpen ?? false}
            onOpenChange={props.onSearchOpenChange ?? (() => undefined)}
            onSearchTasks={props.onSearchTasks}
          />
        </div>
      </div>
      {labelProject ? (
        <ProjectLabelDialog
          key={labelProject.id}
          project={labelProject}
          onClose={() => setLabelProjectId(null)}
        />
      ) : null}
      {waitingOpen ? (
        <div className="decision-sheet-wrap">
          <button
            type="button"
            className="ctx-backdrop"
            aria-label="あなた待ちを閉じる"
            onClick={() => setWaitingOpen(false)}
          />
          {/* biome-ignore lint/a11y/useSemanticElements: 下から出るシートは div で組み、開閉は state で持つ */}
          <div className="decision-sheet" role="dialog" aria-modal="true" aria-label="あなた待ち">
            <div className="ctx-grab" aria-hidden="true" />
            <div className="waiting-sheet-head">
              <span className="waiting-sheet-title">あなた待ち {vm.counts.waiting} 件</span>
              <button
                type="button"
                className="icon-button"
                aria-label="閉じる"
                onClick={() => setWaitingOpen(false)}
              >
                <X size={18} />
              </button>
            </div>
            {vm.questions.length > 0 ? (
              <WaitingSectionHead label="判断" count={vm.questions.length} />
            ) : null}
            <DecisionStack
              snapshot={snapshot}
              now={now}
              variant="sheet"
              session={decisionSession}
            />
            {vm.waitingTasks.length > 0 ? (
              <WaitingSectionHead label="作業" count={vm.waitingTasks.length} />
            ) : null}
            {vm.waitingTasks.map((task) => (
              <WaitingTaskItem key={task.id} snapshot={snapshot} task={task} now={now} />
            ))}
          </div>
        </div>
      ) : null}
    </CtxMenuHost>
  );
}
