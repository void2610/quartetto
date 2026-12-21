import type {
  ConsoleAgendaChange,
  ConsoleAgendaListPage,
  ConsoleAgendaListQuery,
  ConsoleAgentDetail,
  ConsoleApiShape,
  ConsoleArtifactPage,
  ConsoleArtifactQuery,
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

export interface AppProps {
  snapshot: ConsoleSnapshot;
  now: Date;
  route?: ConsoleRoute | string;
  taskDetail?: ConsoleTaskDetail | null;
  onSaveProjectLabel?: ConsoleApiShape["updateProjectLabel"];
  onSubmitInstruction?: (input: InstructionInput) => Promise<WorkerInstruction>;
  agentDetail?: ConsoleAgentDetail | null;
  hostDetail?: ConsoleHostDetail | null;
  /** 詳細を読み直している間は、その画面の形のスケルトンを出す */
  detailLoading?: boolean;
  refreshedAt?: Date;
  syncError?: string | null;
  onRefresh?: () => void;
  onReopenTask?: (id: string, updatedAt: string) => Promise<void>;
  onCompleteHumanTask?: (id: string, updatedAt: string) => Promise<void>;
  onAnswerQuestion?: (id: string, updatedAt: string, answer: string | null) => Promise<void>;
  /** 検索のパレット */
  searchOpen?: boolean;
  onSearchOpenChange?: (open: boolean) => void;
  /** タスクの検索 (Hub の searchTasks)。無ければ snapshot から探す */
  onSearchTasks?: (q: string) => Promise<ConsoleTaskItem[]>;
  /** 終わったタスクを Hub から引く (プロジェクト画面を開いたとき)。無ければ snapshot から出す */
  onLoadFinishedTasks?: (
    projectId: string | null,
    offset: number,
  ) => Promise<ConsoleFinishedTasksPage>;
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
  onMemoryApplied?: (id: string) => Promise<void>;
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
  /** 終わったタスクの最初のページ (テストや事前に引いた場合に渡す) */
  finishedTasks?: ConsoleFinishedTasksPage;
  sidebarOpen?: boolean;
  panelOpen?: boolean;
  onSidebarOpenChange?: (open: boolean) => void;
  onPanelOpenChange?: (open: boolean) => void;
}
