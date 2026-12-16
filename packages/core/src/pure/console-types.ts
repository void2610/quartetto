import type { ArtifactGroup } from "./artifact-view.js";
import type { ConnectionKeyInfo } from "./connection.js";
import type {
  ConductorState,
  ConsoleAttachmentData,
  ConsoleAttachmentMeta,
  ConsoleConversationCursor,
  ConsoleConversationItem,
  ConsoleConversationPage,
  ConsoleMessage,
  ConsoleMessageCreate,
} from "./console-conversation.js";
import type { GuardId } from "./guard-rules.js";
import type { RunnerConsole } from "./runner-setup.js";
import type { SummaryResponse } from "./summary.js";
import type { PoolUsage, UsageFailure } from "./usage.js";
import type { InstructionInput, WorkerInstruction } from "./worker-instruction.js";

/** agenda の1件 (CN-05)。options は question_to_human の選択肢 (CN-07) */
export interface ConsoleAgendaItem {
  id: string;
  kind: string;
  content: string;
  ref: string | null;
  due_at: string | null;
  status: string;
  options: string[];
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
  /** Conductor からの画像: 添付のメタ。古い Hub では届かないので任意 */
  attachments?: ConsoleAttachmentMeta[];
}

/** 確認事項の画面で読む状態。open は開いているもの、done は直近7日に済んだもの */
export type ConsoleAgendaListStatus = "open" | "done";

export type ConsoleAgendaChange = { id: string; updated_at: string } & (
  | { action: "delete"; status: ConsoleAgendaListStatus }
  | { action: "remind"; at: string }
  | { action: "clear" }
);

/** 確認事項の画面の1行 (Agenda.dc.html)。判断のカード (question_to_human) は含まない */
export interface ConsoleAgendaListItem {
  id: string;
  kind: string;
  content: string;
  ref: string | null;
  due_at: string | null;
  status: string;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
  /** ref が tsk_… のときのタスクの題。引けなければ null */
  ref_title: string | null;
  /** ref が con_… / utt_… のときの、その発言の原文。引けなければ null */
  ref_text: string | null;
  /** 会話のその発言へ送るための発言の id (con_…)。utt_… は元の Console の発言。無ければ null */
  ref_message_id: string | null;
}

/** 確認事項の画面の読み取り。cursor は前回の next_cursor をそのまま渡す */
export interface ConsoleAgendaListQuery {
  status: ConsoleAgendaListStatus;
  cursor?: string | null;
}

/** 確認事項の画面の1ページ (30件)。続きがあれば next_cursor が付く */
export interface ConsoleAgendaListPage {
  items: ConsoleAgendaListItem[];
  next_cursor: string | null;
}

/** 確認事項の画面の1ページの件数 */
export const AGENDA_LIST_PAGE_SIZE = 30;

export interface ConsoleTaskItem {
  id: string;
  project_id: string | null;
  parent_id: string | null;
  title: string;
  status: string;
  notes: string;
  data: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

/** active な lease と、その最新の worker.status (CN-05) */
export interface ConsoleLeaseItem {
  id: string;
  /** lease のエージェント (leases.agent_id) */
  agent_id: string | null;
  /** lease のホスト (leases.host_id)。ホストが決まらない lease と古い Hub では null / 無し */
  host_id?: string | null;
  project_id: string;
  task_id: string | null;
  status: string;
  external_ref: Record<string, unknown>;
  acquired_at: string;
  updated_at: string;
  provider_id?: string | null;
  instruction_closed?: boolean;
  latest_worker_status: string | null;
  /** 最新の worker.status の時刻 (CN-19 の「停止中」判定の基準) */
  latest_worker_status_at: string | null;
  /** Runner が報告した作業の要約(120字まで)。まだ送られていなければ null */
  activity_text: string | null;
  /** Worker が最後に動いた時刻。まだ送られていなければ null */
  last_activity_at: string | null;
  /** タスクの人間向けの成果物の新しい順の先頭 (作業カードに出す)。snapshot の lease だけに付く */
  artifacts?: ConsoleArtifactBrief[];
  /** タスクの人間向けの成果物の総数。snapshot の lease だけに付く */
  artifact_total?: number;
}

/** 作業カードと成果物の画面の行に出す成果物。data は題 (title か message の1行目) だけを渡す */
export interface ConsoleArtifactBrief {
  id: string;
  task_id: string | null;
  lease_id: string | null;
  kind: string;
  ref: string;
  state: string | null;
  title: string | null;
  created_at: string;
}

/** 成果物の画面の1行。タスクの題とプロジェクト、作った lease のエージェントの名前を付ける */
export interface ConsoleArtifactListItem extends ConsoleArtifactBrief {
  task_title: string | null;
  project_id: string | null;
  agent_name: string | null;
}

/** 成果物の画面の続きの位置 (作った時刻と id) */
export interface ConsoleArtifactCursor {
  created_at: string;
  id: string;
}

/** 成果物の画面の読み取り。project_id を渡すとそのプロジェクトのタスクの成果物だけにする */
export interface ConsoleArtifactQuery {
  group: ArtifactGroup;
  project_id?: string | null;
  cursor?: ConsoleArtifactCursor | null;
  limit?: number;
}

/** 成果物の画面の1ページ。counts は最初のページ (cursor 無し) だけに付く */
export interface ConsoleArtifactPage {
  items: ConsoleArtifactListItem[];
  counts: Record<ArtifactGroup, number> | null;
  next_cursor: ConsoleArtifactCursor | null;
}

/** Worker の「いまの作業の1行」の上限 */
export const ACTIVITY_TEXT_MAX_LENGTH = 120;

/** 最後の動きからこの時間を超えたら、動きが止まったとみなす */
export const ACTIVITY_STALE_MS = 15 * 60_000;

/**
 * 任意の発言・メモから「いまの作業の1行」を作る。
 * 先頭の意味のある行を取り、空白を1つに寄せ、120字までに切り詰める。
 * Muse の note の接頭辞 ("Muse のスレッド: ") は作業の内容ではないので外す。
 */
export function activityLine(text: string | null | undefined): string | null {
  if (!text) return null;
  const cleaned = text
    .replace(/^Muse のスレッド:\s*/, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .find((line) => line.length > 0);
  if (!cleaned || /^(?:`{3,}\s*)?qt-report$/i.test(cleaned)) return null;
  if (
    /\b(?:qtd_|qti_|sk-|gh[pousr]_|github_pat_|xox[baprs]-)[a-z0-9_-]+|\b(?:authorization\s*:|bearer\s+|[a-z0-9_]*(?:token|password|secret|api_key)\s*[=:])|-----BEGIN .*PRIVATE KEY/i.test(
      cleaned,
    )
  )
    return "認証情報を含む操作";
  const chars = [...cleaned];
  return chars.length > ACTIVITY_TEXT_MAX_LENGTH
    ? chars.slice(0, ACTIVITY_TEXT_MAX_LENGTH).join("")
    : cleaned;
}

/** 最後の動きから15分を超えているか。時刻が無いときと、閉じた lease では false */
export function isLeaseActivityStale(
  lease: Pick<ConsoleLeaseItem, "last_activity_at"> & { status?: string },
  now: Date,
): boolean {
  if (!lease.last_activity_at) return false;
  if (lease.status !== undefined && lease.status !== "active") return false;
  const t = Date.parse(lease.last_activity_at);
  return Number.isFinite(t) && now.getTime() - t > ACTIVITY_STALE_MS;
}

/** Hub の projects の1件 (CN-23)。snapshot には status: active だけが入る */
export interface ConsoleProjectItem {
  id: string;
  name: string;
  repo: string | null;
  config: Record<string, unknown>;
  status: string;
  created_at: string;
  updated_at: string;
  /** FIX-58: 目印の絵文字 (1つ)。無い・空は null として扱う */
  emoji?: string | null;
  /** FIX-58: 表示名 (最大40字)。無い・空は id (name) で出す */
  display_name?: string | null;
  /** FIX-66: 並び順 (10, 20, 30…)。一覧・メニュー・検索はこの順に出す */
  sort_order?: number;
  /** 左の一覧から隠した時刻。null は出す。隠すのは左の一覧だけで、ほかの画面には出し続ける */
  hidden_at?: string | null;
}

/** Hub の pools の1件 (CN-23)。active は使用数 (active な lease の数) */
export interface ConsolePoolItem {
  id: string;
  capacity: number | null;
  paused_until: string | null;
  manual_paused_until?: string | null;
  usage_paused_until?: string | null;
  usage_failed_at?: string | null;
  usage_failure?: UsageFailure | null;
  description: string;
  /** 最後に取得できた契約枠の使用量。未計測なら null */
  usage?: PoolUsage | null;
  active: number;
  created_at: string;
  updated_at: string;
}

/** Hub の agents の1件 (docs/design/agents-hosts.md)。active は active な lease の数 */
export interface ConsoleAgentItem {
  is_primary?: boolean;
  id: string;
  kind: string;
  name: string;
  pool_id: string | null;
  needs: string[];
  abilities: string[];
  max_concurrency: number | null;
  config: Record<string, unknown>;
  enabled: boolean;
  sort_order: number;
  active: number;
  /** 対応ホスト ID (agentFitHostIds の計算結果。ホストの並びのまま) */
  fit_host_ids: string[];
  created_at: string;
  updated_at: string;
}

/** Hub の providers の1件。Claude API の行の下に一段下げて並べる (Resources.dc.html) */
export interface ConsoleProviderItem {
  id: string;
  name: string;
  pool_id: string | null;
  enabled: boolean;
  sort_order: number;
  max_concurrency: number | null;
  /** 提供先の行のモデル。null は作業の種類で決まる */
  model: string | null;
  active: number;
  /** 鍵のあるホストの数 (鍵のラベルを持つホスト) */
  key_host_count: number;
  /** 最後に使った時刻 (その提供先の lease の acquired_at の最大)。無ければ null */
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Hub の hosts の1件。active は Conductor の lease を除く active な lease の数 (ホストの空きに数えない) */
export interface ConsoleHostItem {
  id: string;
  name: string;
  start: string;
  labels: string[];
  labels_reported_at: string | null;
  max_concurrency: number | null;
  one_lease_per_project: boolean;
  config: Record<string, unknown>;
  enabled: boolean;
  sort_order: number;
  active: number;
  /** 中継で入るホストは接続中なら true、切れていれば false。コンテナを作るホストは null */
  connected: boolean | null;
  created_at: string;
  updated_at: string;
}

/** artifacts の1件 (CN-23 のタスク詳細) */
export interface ConsoleArtifactItem {
  id: string;
  task_id: string | null;
  lease_id: string | null;
  kind: string;
  ref: string;
  state: string | null;
  data: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface ConsoleTaskStart {
  kind: string;
  status: "queued" | "starting" | "failed";
  reason: string | null;
}

/** task(id) の中身 (CN-23)。タスク本体と lease・artifact・直近のイベント */
export interface ConsoleTaskDetail {
  start?: ConsoleTaskStart;
  instructions?: WorkerInstruction[];
  task: ConsoleTaskItem;
  leases: ConsoleLeaseItem[];
  artifacts: ConsoleArtifactItem[];
  events: ConsoleEventItem[];
}

/** エージェントとホストの詳細の経過の1件。閉じた lease のタスク名も出すため、lease の結びつきを付ける */
export interface ConsoleResourceEventItem extends ConsoleEventItem {
  task_title: string | null;
  agent_id: string | null;
  host_id: string | null;
}

/** agent(id) の中身。エージェント本体と active な lease・経過 (新しい順、上限50件) */
export interface ConsoleAgentDetail {
  guard_history?: { rule: GuardId; created_at: string }[];
  agent: ConsoleAgentItem;
  leases: ConsoleLeaseItem[];
  events: ConsoleResourceEventItem[];
}

/** host(id) の中身。ホスト本体と active な lease (Conductor のものを含む)・経過 (新しい順、上限50件) */
export interface ConsoleHostDetail {
  host: ConsoleHostItem;
  leases: ConsoleLeaseItem[];
  events: ConsoleResourceEventItem[];
}

export interface ConsolePrItem {
  id: string;
  ref: string;
  state: string | null;
  task_id: string | null;
  lease_id: string | null;
  task_title: string | null;
  project_id: string | null;
  project_repo: string | null;
  updated_at: string;
  /** PR の題と URL (artifact の data)。本文は渡さない */
  title: string | null;
  url: string | null;
  draft: boolean;
  /** いまの head の CI (pending / passed / failed)。CI の無いリポジトリでは null */
  ci: string | null;
}

export interface ConsoleEventItem {
  seq: number;
  task_id: string | null;
  lease_id: string | null;
  type: string;
  payload: Record<string, unknown>;
  created_at: string;
}

/** CN-05 の読み取りをまとめた画面用のスナップショット。conversation と conductor は CN-18、projects / agents / pools は CN-23 で追加 */
export interface ConsoleSnapshot {
  summary: SummaryResponse;
  agenda: ConsoleAgendaItem[];
  /**
   * FIX-59: 今回の判断の束で決めたもの (kind: question_to_human で status: done、
   * resolved_at が open の question_to_human の最古の created_at 以降。resolved_at 順)。
   * open が無ければ空。古い Hub では届かないので任意
   */
  decided_agenda?: ConsoleAgendaItem[];
  tasks: ConsoleTaskItem[];
  leases: ConsoleLeaseItem[];
  prs: ConsolePrItem[];
  events: ConsoleEventItem[];
  conversation: ConsoleConversationItem[];
  conductor: ConductorState | null;
  projects: ConsoleProjectItem[];
  pools: ConsolePoolItem[];
  /** エージェントとホスト (リソース画面)。古い Hub では届かない */
  agents?: ConsoleAgentItem[];
  hosts?: ConsoleHostItem[];
  /** API 提供先 (リソース画面)。古い Hub では届かない */
  providers?: ConsoleProviderItem[];
  /** Conductor を起こした回数 (イベント conductor.wake の route: submit)。古い Hub では届かない */
  conductor_wakes?: ConductorWakeStats;
  /** 記憶の見直しの答え待ち (open) の件数。左の一覧に出す。古い Hub では届かない */
  memory_review_count?: number;
  /** 未完了の確認事項 (判断のカード以外) の件数。左の一覧の「確認事項」に出す。古い Hub では届かない */
  agenda_open_count?: number;
}

/** 記憶の画面の1件 (docs/design/memory-review.md)。deleted は出さない */
export interface ConsoleMemoryItem {
  id: string;
  scope: string;
  kind: string;
  content: string;
  source_kind: string;
  quote: string | null;
  status: "active" | "superseded";
  supersedes: string | null;
  /** 置き換え済みにしたときに整理役が残した理由。古い Hub では届かない */
  change_reason?: string | null;
  created_at: string;
}

/** 整理役の担当の組 (organizer_settings の3列)。3つとも null は既定のクラウド */
export interface ConsoleOrganizerSettings {
  agent_id: string | null;
  provider_id: string | null;
  host_id: string | null;
  /** 設定を変えた時刻。まだ一度も変えていなければ null */
  updated_at: string | null;
}

/** 整理役のプルダウンの1件。label は「agent × ホスト」(ホストが無ければ agent 名だけ) */
export interface ConsoleOrganizerChoice {
  agent_id: string;
  provider_id: string | null;
  host_id: string | null;
  label: string;
  /** いま起こせるか。選んでいる組だけは起こせなくても並べ、そのとき false */
  available: boolean;
}

/** 担当の保存の結果。候補に出ない組は 422 の理由をそのまま返し、選択を戻させる */
export type ConsoleOrganizerSettingsResult =
  | { ok: true; settings: ConsoleOrganizerSettings }
  | { ok: false; status: number; error: string };

/** 整理役のカードに出す、直近の整理の記録 (organizer_run) と、その後に足した記憶の数 */
export interface ConsoleOrganizerInfo {
  /** 前回の整理の時刻 (organizer_run の created_at)。記録が無ければ null */
  last_run_at: string | null;
  /** 整理役を起こしたきっかけ。"daily" は「日次」、"now" は「その場」、それ以外はチップを出さない */
  trigger: string | null;
  /** その回に直した件数 (data.changed の件数) */
  changed: number;
  /** その回に見直しに出した件数 (data.reviews の件数) */
  reviews: number;
  /** 前回の整理より後に足した記憶の件数 */
  added_since: number;
  /** 選んでいる担当。古い Hub では届かない */
  settings?: ConsoleOrganizerSettings;
  /** いま起こせる組と、選んでいる組。古い Hub では届かない */
  choices?: ConsoleOrganizerChoice[];
  /** 選んでいる組が起こせない理由の1行。起こせるときと既定のときは null */
  waiting_reason?: string | null;
  /** 前回を回した担当の表示名。organizer_run の data に無ければ null */
  run_agent?: string | null;
  /** 前回が失敗したか。data に失敗の記録が無ければ false */
  run_failed?: boolean;
  /** 前回の失敗の理由の1行。data に無ければ null */
  run_error?: string | null;
}

/** Console の起動・終了ボタン。結果は中継エージェントの返事として会話に出るので、頼めたかだけを返す */
export type ConsoleConductorPowerResult = { ok: true; host: string } | { ok: false; error: string };

/** 「いま整理する」(POST /v1/dreaming/run) の結果 */
export interface ConsoleDreamingRunResult {
  ref: string;
  proposals: number;
  merged: number;
  already: boolean;
}

/** 答え待ちの見直しの項目 */
export interface ConsoleMemoryReviewItem {
  id: string;
  kind: "conflict" | "overlap" | "empty" | "stale";
  scope: string;
  title: string;
  why: string;
  /** conflict は古い・新しいの順の2件 */
  memory_ids: string[];
  proposal: string | null;
  created_at: string;
}

/** 整理役が直すのを待っている見直し (status: answered)。自分で書いた指示と、記憶を開いて送った指示 */
export interface ConsoleMemoryWaitingItem {
  id: string;
  /** instruction は記憶を開いて送った指示 */
  kind: ConsoleMemoryReviewItem["kind"] | "instruction";
  title: string;
  instruction: string | null;
  memory_ids: string[];
  answered_at: string;
}

/** 記憶の画面を開いたときに引く中身 */
export interface ConsoleMemoryData {
  memories: ConsoleMemoryItem[];
  reviews: ConsoleMemoryReviewItem[];
  /** 古い Hub では届かない */
  waiting?: ConsoleMemoryWaitingItem[];
  /** 整理役のカードの中身。古い Hub では届かない */
  organizer?: ConsoleOrganizerInfo | null;
}

/** 人間が Console で足す記憶 */
export interface ConsoleMemoryCreate {
  content: string;
  kind: "decision" | "fact" | "lesson" | "preference";
  /** global かプロジェクトの id */
  scope: string;
}

/** 見直しへの答え (POST /v1/memory-reviews/:id/answer と同じ形) */
export interface ConsoleMemoryReviewAnswer {
  choice: string;
  instruction?: string | null;
  selected_ids?: string[] | null;
}

export interface ConductorWakeStats {
  /** 日本時間の今日 0 時からの回数 */
  today: number;
  /** 数え始めの時刻 (ISO) */
  since: string;
}

/** 起こされるたびに Conductor が読み直す文脈の推定 (トークン) */
export const CONDUCTOR_TOKENS_PER_WAKE = 420_000;

/** 日本時間の今日 0 時 (ISO) */
export function jstDayStart(now: Date): string {
  const offset = 9 * 60 * 60_000;
  const day = Math.floor((now.getTime() + offset) / 86_400_000) * 86_400_000;
  return new Date(day - offset).toISOString();
}

/** Conductor の欄に出す1日の起こした回数と推定トークン */
export function conductorWakeText(stats: ConductorWakeStats | undefined | null): string {
  if (!stats) return "";
  const man = Math.round((stats.today * CONDUCTOR_TOKENS_PER_WAKE) / 10_000);
  return `今日の起こし ${stats.today} 回（推定 ${man.toLocaleString("ja-JP")} 万トークン）`;
}

/** 終わったタスク (done / cancelled) の1ページ。snapshot には入れず、プロジェクト画面を開いたときに引く */
export interface ConsoleFinishedTasksPage {
  tasks: ConsoleTaskItem[];
  /** そのプロジェクトの終わったタスクの総数 */
  total: number;
  limit: number;
  offset: number;
}

/** 終わったタスクの1ページの大きさ */
export const FINISHED_TASKS_PAGE_SIZE = 20;

/** Console が Hub の ConsoleApi (WorkerEntrypoint) に対して使う RPC の形 (CN-03, CN-05, CN-06, CN-23) */
export interface ConsoleMediaRead {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array | null;
}

export interface ConsoleApiShape extends RunnerConsole {
  summary(): Promise<SummaryResponse>;
  agenda(): Promise<ConsoleAgendaItem[]>;
  /** 確認事項の画面: 判断のカード以外の控えを状態ごとに30件ずつ返す */
  changeAgenda(change: ConsoleAgendaChange): Promise<{ ok: true }>;
  agendaList(query: ConsoleAgendaListQuery): Promise<ConsoleAgendaListPage>;
  tasks(): Promise<ConsoleTaskItem[]>;
  /** プロジェクトの終わったタスクを updated_at の新しい順に1ページ返す。projectId が null ならプロジェクト無し */
  finishedTasks(
    projectId: string | null,
    limit?: number,
    offset?: number,
  ): Promise<ConsoleFinishedTasksPage>;
  leases(): Promise<ConsoleLeaseItem[]>;
  prs(): Promise<ConsolePrItem[]>;
  events(): Promise<ConsoleEventItem[]>;
  projects(): Promise<ConsoleProjectItem[]>;
  pools(): Promise<ConsolePoolItem[]>;
  agents(): Promise<ConsoleAgentItem[]>;
  providers(): Promise<ConsoleProviderItem[]>;
  hosts(): Promise<ConsoleHostItem[]>;
  connectionKeys(): Promise<ConnectionKeyInfo[]>;
  task(id: string): Promise<ConsoleTaskDetail>;
  submitWorkerInstruction(input: InstructionInput): Promise<WorkerInstruction>;
  /** エージェントの詳細: 本体・active な lease・経過 (新しい順、上限50件) */
  agent(id: string): Promise<ConsoleAgentDetail>;
  /** ホストの詳細: 本体・active な lease・経過 (新しい順、上限50件) */
  host(id: string): Promise<ConsoleHostDetail>;
  /** 検索のパレット用: Hub の GET /v1/tasks?q= に当たる読み取り */
  searchTasks(q: string): Promise<ConsoleTaskItem[]>;
  snapshot(): Promise<ConsoleSnapshot>;
  /** 会話の before より古い発言を limit 件、古い順に返す */
  conversationBefore(
    before: ConsoleConversationCursor,
    limit: number,
  ): Promise<ConsoleConversationPage>;
  postMessage(input: ConsoleMessageCreate): Promise<ConsoleMessage>;
  /** CN-29: answer の取り消し。送った伝言を消し、agenda を open に戻す */
  unanswer(ref: string): Promise<{ ok: boolean }>;
  /** FIX-58: プロジェクトの目印と表示名だけを変える。id と repo は変えない */
  updateProjectLabel(
    id: string,
    input: { emoji: string | null; display_name: string | null },
  ): Promise<{ ok: boolean }>;
  /** FIX-66: プロジェクトの並びをまとめて保存する。渡された順に sort_order を振り直す */
  reorderProjects(ids: string[]): Promise<{ ok: boolean }>;
  /** 左の一覧からプロジェクトを隠す (true) か戻す (false)。並び順は変えない */
  setProjectHidden(id: string, hidden: boolean): Promise<{ ok: boolean }>;
  /** エージェントの優先の順をまとめて保存する。渡された順に sort_order を振り直す */
  reorderAgents(ids: string[]): Promise<{ ok: boolean }>;
  reorderProviders(ids: string[]): Promise<{ ok: boolean }>;
  /** ホストの優先の順をまとめて保存する。渡された順に sort_order を振り直す */
  reorderHosts(ids: string[]): Promise<{ ok: boolean }>;
  /** エージェントの使う／使わない・同時に動かせる数を変える。指定した項目だけ変え、無ければ断る */
  updateAgentSettings(
    id: string,
    input: { is_primary?: unknown; enabled?: unknown; max_concurrency?: unknown },
  ): Promise<{ ok: boolean }>;
  updateProviderSettings(
    id: string,
    input: { enabled?: unknown; max_concurrency?: unknown },
  ): Promise<{ ok: boolean }>;
  /** ホストの使う／使わない・同時に動かせる数を変える。指定した項目だけ変え、無ければ断る */
  updateHostSettings(
    id: string,
    input: { enabled?: unknown; max_concurrency?: unknown },
  ): Promise<{ ok: boolean }>;
  /** CN-26: 添付の実体を取る。無ければ null */
  attachment(id: string): Promise<ConsoleAttachmentData | null>;
  /** Worker の録画を Range に応えて取る (docs/design/worker-recordings.md)。無ければ status 404 */
  media(id: string, range: string | null): Promise<ConsoleMediaRead>;
  /** CN-25: 返事・伝言・様子の変化を最大 timeoutMs 待つ。変化があれば true */
  waitForChange(timeoutMs: number): Promise<boolean>;
  /** 記憶の画面: active と置き換え済みの記憶と、答え待ちの見直し */
  memoryData(): Promise<ConsoleMemoryData>;
  /** 「いま整理する」: 日次を待たずに dreaming をその場で回す (POST /v1/dreaming/run と同じ) */
  runDreaming(): Promise<ConsoleDreamingRunResult>;
  /** 整理役の担当の保存。候補に出ない組は 422 の結果で返し、表は変えない */
  updateOrganizerSettings(input: {
    agent_id: string | null;
    provider_id: string | null;
    host_id: string | null;
  }): Promise<ConsoleOrganizerSettingsResult>;
  /** 見直しに答える。選択肢で決まる直しは Hub がその場で行う */
  answerMemoryReview(id: string, input: ConsoleMemoryReviewAnswer): Promise<{ ok: boolean }>;
  /** 記憶を開いて整理役に指示を出す */
  memoryInstruction(memoryId: string, text: string): Promise<{ ok: boolean }>;
  /** 人間が記憶を足す (POST /v1/memories と同じ。source は console、source_kind は human) */
  addMemory(input: ConsoleMemoryCreate): Promise<{ id: string }>;
  /** 記憶を消す (PATCH /v1/memories/:id {status: "deleted"} と同じ) */
  deleteMemory(id: string): Promise<{ ok: boolean }>;
  /** タスクを消す (PATCH /v1/tasks/:id {status: "cancelled"} と同じ。task.cancelled の出来事が残る) */
  cancelTask(id: string): Promise<{ ok: boolean }>;
  /** 成果物の画面: 人間向けの成果物を作った順の新しい順に1ページ返す */
  artifacts(query: ConsoleArtifactQuery): Promise<ConsoleArtifactPage>;
  /** Conductor の稼働ホストの中継エージェントに起動 (start) か終了 (stop) を頼む (POST /v1/console/conductor/power と同じ) */
  conductorPower(action: "start" | "stop"): Promise<ConsoleConductorPowerResult>;
}
