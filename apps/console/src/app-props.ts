import type {
  ConsoleAgendaChange,
  ConsoleAgendaListPage,
  ConsoleAgendaListQuery,
  ConsoleAgentDetail,
  ConsoleApiShape,
  ConsoleArtifactPage,
  ConsoleArtifactQuery,
  ConsoleConversationCursor,
  ConsoleConversationPage,
  ConsoleFinishedTasksPage,
  ConsoleHostDetail,
  ConsoleMemoryCreate,
  ConsoleMemoryData,
  ConsoleMemoryReviewAnswer,
  ConsoleOrganizerSettingsResult,
  ConsoleRoute,
  ConsoleSnapshot,
  ConsoleTaskDetail,
  ConsoleTaskItem,
} from "@quartetto/core/pure/console";
import type { InstructionInput, WorkerInstruction } from "@quartetto/core/pure/worker-instruction";
import type { ConductorPowerAction, ConductorPowerPending, LocalSendState } from "./view.js";

export interface AppProps {
  snapshot: ConsoleSnapshot;
  now: Date;
  local?: LocalSendState;
  route?: ConsoleRoute | string;
  taskDetail?: ConsoleTaskDetail | null;
  onSaveProjectLabel?: ConsoleApiShape["updateProjectLabel"];
  onSubmitInstruction?: (input: InstructionInput) => Promise<WorkerInstruction>;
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
  onChangeAgenda?: (command: ConsoleAgendaChange) => Promise<void>;
  /** 確認事項の画面の1ページを引く。無ければ空の画面を出す */
  onLoadAgenda?: (query: ConsoleAgendaListQuery) => Promise<ConsoleAgendaListPage>;
  onAnswerMemoryReview?: (id: string, answer: ConsoleMemoryReviewAnswer) => Promise<void>;
  onMemoryInstruction?: (memoryId: string, text: string) => Promise<void>;
  onAddMemory?: (input: ConsoleMemoryCreate) => Promise<void>;
  onDeleteMemory?: (id: string, keepalive?: boolean) => Promise<void>;
  onDreamingRun?: () => Promise<void>;
  onOrganizerSettingsSave?: (input: {
    agent_id: string | null;
    provider_id: string | null;
    host_id: string | null;
  }) => Promise<ConsoleOrganizerSettingsResult>;
  /** プロジェクト画面でタスクを消す (Hub の取り消し)。6秒の戻せる知らせの後に呼ばれる */
  onCancelTask?: (id: string, keepalive?: boolean) => Promise<void>;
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
