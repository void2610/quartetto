// Console (15節) の型と検証。外部依存なし (MR-02: mod へコピーされる)。
// RPC の入出力の型は Hub と Console がここで共有する (CN-09)。
import type { ArtifactGroup } from "./artifact-view.js";
import type { SummaryResponse } from "./summary.js";
import type { PoolUsage } from "./usage.js";

export const CONSOLE_MESSAGE_ACTIONS = ["answer", "go", "stop", "check", "retry", "note"] as const;
export type ConsoleMessageAction = (typeof CONSOLE_MESSAGE_ACTIONS)[number];

/** Conductor へ渡す文の頭。ふつうの発言 (note) は人間が書いた種類ではないので出さない */
export function consoleMessageHead(
  action: string | null | undefined,
  ref: string | null | undefined,
): string {
  return [action === "note" ? "" : (action ?? ""), ref ?? ""].filter((p) => p.length > 0).join(" ");
}

/** console_messages.source (CN-18)。console = Console の画面から、chat = Claude のアプリや端末から (CN-16) */
export const CONSOLE_MESSAGE_SOURCES = ["console", "chat"] as const;
export type ConsoleMessageSource = (typeof CONSOLE_MESSAGE_SOURCES)[number];

/** 伝言への画像の添付 (CN-26)。実体は Hub の D1 に置き、一覧にはメタだけを載せる */
export interface ConsoleAttachmentMeta {
  id: string;
  mime: string;
  size: number;
}

/** 添付の入力 (Console から Hub へ送る形) */
export interface ConsoleAttachmentInput {
  mime: string;
  data_base64: string;
}

/** 添付の実体 (取得の応答) */
export interface ConsoleAttachmentData extends ConsoleAttachmentMeta {
  data_base64: string;
}

/** CN-26: 伝言1件に付けられる画像の数と1枚の大きさの上限 */
export const MAX_ATTACHMENTS_PER_MESSAGE = 4;
export const MAX_ATTACHMENT_BYTES = 1_572_864;

/** base64 の文字列から元のバイト数を出す (パディング込み) */
export function base64ByteLength(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

/** console_messages の1件 (CN-07)。id は con_ + 16進16桁 */
export interface ConsoleMessage {
  id: string;
  action: ConsoleMessageAction;
  ref: string | null;
  text: string | null;
  created_at: string;
  picked_at: string | null;
  source: ConsoleMessageSource;
  /** Conductor の会話に入ったと mod が確かめた時刻。入っていなければ null */
  delivered_at?: string | null;
  /** 渡し直しを諦めた時刻。届けられなかった伝言だけに入る */
  delivery_failed_at?: string | null;
  /** CN-26: 添付のメタ (実体は attachment(id) で取る) */
  attachments: ConsoleAttachmentMeta[];
}

/** console_replies の1件 (CN-13, CN-18)。id は cor_ + 16進16桁。text は Conductor の answer の原文 */
export interface ConsoleReply {
  id: string;
  text: string;
  in_reply_to: string | null;
  turn_id: string | null;
  created_at: string;
  /** Conductor からの画像 (CN-27): 添付のメタ (実体は attachment(id) で取る) */
  attachments?: ConsoleAttachmentMeta[];
}

/** CN-13 の返事の書き込み入力 */
export interface ConsoleReplyCreate {
  text: string;
  in_reply_to?: string | null;
  turn_id?: string | null;
  /** Conductor からの画像: 最大4枚、各1.5MBまで */
  attachments?: ConsoleAttachmentInput[];
}

/** CN-16 の chat 発言の書き込み入力。action が無ければ note として記録する */
export interface ConsoleChatMessageCreate {
  source: "chat";
  text: string;
  action?: ConsoleMessageAction;
  ref?: string | null;
}

/** conductor_state の1行 (CN-15, CN-18)。id は常に "conductor" */
export type ConductorStateValue = "working" | "idle";
export interface ConductorState {
  id: "conductor";
  state: ConductorStateValue;
  session_id: string | null;
  turn_started_at: string | null;
  turn_completed_at: string | null;
  heartbeat_at: string | null;
  updated_at: string;
  /** Claude の使用量が上限 (100%) で止まっている間、その窓が戻る時刻。止まっていなければ null */
  usage_limit_until?: string | null;
  /** 人間が Console で終了した時刻。起動するか、終了の後に Conductor が動き出したら null */
  stopped_by_human_at?: string | null;
}

/** CN-15 の様子の更新入力 */
export interface ConductorStateUpdate {
  state: ConductorStateValue;
  session_id?: string | null;
  turn_started_at?: string | null;
  turn_completed_at?: string | null;
  heartbeat_at?: string | null;
  /** 省いたら Hub は今の値を保つ。null で消す */
  usage_limit_until?: string | null;
}

/** 使用量の上限で止まっている間だけ、その戻る時刻を返す。戻る時刻を過ぎていたら null */
export function conductorUsageLimitUntil(
  conductor: ConductorState | null | undefined,
  now: Date,
): string | null {
  const until = conductor?.usage_limit_until;
  if (!until) return null;
  const t = Date.parse(until);
  return Number.isFinite(t) && t > now.getTime() ? until : null;
}

/** CN-14 の会話の1件。console_messages と console_replies を時刻順に混ぜたもの */
export interface ConsoleConversationItem {
  kind: "message" | "reply";
  id: string;
  text: string | null;
  created_at: string;
  /** kind が message のときだけ */
  action?: ConsoleMessageAction;
  ref?: string | null;
  picked_at?: string | null;
  delivered_at?: string | null;
  delivery_failed_at?: string | null;
  source?: ConsoleMessageSource;
  /** CN-26 / Conductor 画像: 添付のメタ (message と reply の両方) */
  attachments?: ConsoleAttachmentMeta[];
  /** kind が reply のときだけ */
  in_reply_to?: string | null;
  turn_id?: string | null;
}

/** messages と replies を時刻順 (古い順) に混ぜ、直近 limit 件だけを返す (CN-14) */
export function buildConversation(
  messages: ConsoleMessage[],
  replies: ConsoleReply[],
  limit = 50,
): ConsoleConversationItem[] {
  const items: ConsoleConversationItem[] = [
    ...messages.map(
      (m): ConsoleConversationItem => ({
        kind: "message",
        id: m.id,
        text: m.text,
        created_at: m.created_at,
        action: m.action,
        ref: m.ref,
        picked_at: m.picked_at,
        delivered_at: m.delivered_at ?? null,
        delivery_failed_at: m.delivery_failed_at ?? null,
        source: m.source,
        attachments: m.attachments ?? [],
      }),
    ),
    ...replies.map(
      (r): ConsoleConversationItem => ({
        kind: "reply",
        id: r.id,
        text: r.text,
        created_at: r.created_at,
        in_reply_to: r.in_reply_to,
        turn_id: r.turn_id,
        attachments: r.attachments ?? [],
      }),
    ),
  ];
  items.sort((a, b) =>
    a.created_at === b.created_at ? (a.id < b.id ? -1 : 1) : a.created_at < b.created_at ? -1 : 1,
  );
  return limit > 0 ? items.slice(-limit) : items;
}

/** 会話の並びの位置 (created_at と id)。同じ created_at の発言も id で一意に並ぶ */
export interface ConsoleConversationCursor {
  created_at: string;
  id: string;
}

/** 会話の古いページ。items は古い順、has_more はさらに古い発言が残っているか */
export interface ConsoleConversationPage {
  items: ConsoleConversationItem[];
  has_more: boolean;
}

/** 会話の古いページの大きさ */
export const CONVERSATION_PAGE_SIZE = 50;

/** 会話の並び (created_at → id の昇順) での比較 */
export function compareConversationPosition(
  a: ConsoleConversationCursor,
  b: ConsoleConversationCursor,
): number {
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
  return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
}

/**
 * 読み足した古い発言 (kept) と最新の会話 (latest) をつなぐ。latest の一番古い発言より
 * 前の kept だけを残し、latest の範囲は latest をそのまま使う (消えた発言を残さないため)
 */
export function joinConversation<T extends ConsoleConversationCursor>(kept: T[], latest: T[]): T[] {
  const head = latest[0];
  const older = head ? kept.filter((k) => compareConversationPosition(k, head) < 0) : kept.slice();
  return [...older, ...latest];
}

/** 2つの会話を id で重ねて並べ直す。同じ id は after を採る */
export function mergeConversationById<T extends ConsoleConversationCursor>(
  before: T[],
  after: T[],
): T[] {
  const byId = new Map<string, T>();
  for (const item of before) byId.set(item.id, item);
  for (const item of after) byId.set(item.id, item);
  return [...byId.values()].sort(compareConversationPosition);
}

/** 「詳しく聞く」の伝言の文の頭。ref はカードの id、続きにカードの問いを置く */
export const ASK_ABOUT_PREFIX = "このカードについて詳しく教えてください：";

/** 「詳しく聞く」で送る伝言 (action: note) の文。カードの問いをそのまま入れる */
export function askAboutText(question: string): string {
  return `${ASK_ABOUT_PREFIX}${question}`;
}

/** その文が「詳しく聞く」の伝言か */
export function isAskAboutText(text: string | null | undefined): boolean {
  return typeof text === "string" && text.startsWith(ASK_ABOUT_PREFIX);
}

/** 会話の中の「詳しく聞く」の伝言 (kind: message / action: note / ref がカードの id) */
export function askAboutMessages(
  conversation: ConsoleConversationItem[],
): ConsoleConversationItem[] {
  return conversation.filter(
    (i) => i.kind === "message" && i.action === "note" && !!i.ref && isAskAboutText(i.text),
  );
}

/**
 * そのカードへの説明。返事の in_reply_to が、そのカードへの「詳しく聞く」の
 * 伝言の id のものと、返事に ref が付いていれば ref がカードの id のもの
 */
export function explanationsFor(
  conversation: ConsoleConversationItem[],
  refId: string,
): ConsoleConversationItem[] {
  const askIds = new Set(
    askAboutMessages(conversation)
      .filter((m) => m.ref === refId)
      .map((m) => m.id),
  );
  return conversation.filter(
    (i) =>
      i.kind === "reply" &&
      ((i.in_reply_to != null && askIds.has(i.in_reply_to)) ||
        (i as { ref?: string | null }).ref === refId),
  );
}

/** 説明がまだ付いていない「詳しく聞く」のカードの id の集合 (「詳しく聞いています」の印の判定) */
export function pendingAskRefs(conversation: ConsoleConversationItem[]): Set<string> {
  const pending = new Set<string>();
  for (const m of askAboutMessages(conversation)) {
    if (m.ref && explanationsFor(conversation, m.ref).length === 0) pending.add(m.ref);
  }
  return pending;
}

/** GFM の自動リンクは空白まで URL とみなし、直後の全角の文字までリンクにするので、その境目で URL を <> で閉じる (コードの中は触らない) */
export function closeBareUrls(text: string): string {
  return text
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(/(?<!\]\(|<)https?:\/\/[!-~]+(?=[^\s!-~])/g, (url) => {
            const end = urlEnd(url);
            return `<${url.slice(0, end)}>${url.slice(end)}`;
          }),
    )
    .join("");
}

/** URL の後ろに付いた句読点と、対の無い閉じ括弧を外した長さ */
function urlEnd(url: string): number {
  let end = url.length;
  while (end > 0 && /[.,;:!?'"*]/.test(url.charAt(end - 1))) end--;
  const open = (url.match(/\(/g) ?? []).length;
  const close = (url.match(/\)/g) ?? []).length;
  if (url.charAt(end - 1) === ")" && close > open) end--;
  return end;
}

export interface TextPiece {
  kind: "text" | "url";
  text: string;
  start: number;
}

/** Markdown で描かない文の裸の URL を切り出す。URL の終わりは closeBareUrls と同じ */
export function splitBareUrls(text: string): TextPiece[] {
  const pieces: TextPiece[] = [];
  let last = 0;
  for (const m of text.matchAll(/https?:\/\/[!-~]+/g)) {
    const start = m.index ?? 0;
    const url = m[0].slice(0, urlEnd(m[0]));
    if (url.length <= "https://".length) continue;
    if (start > last) pieces.push({ kind: "text", text: text.slice(last, start), start: last });
    pieces.push({ kind: "url", text: url, start });
    last = start + url.length;
  }
  if (last < text.length) pieces.push({ kind: "text", text: text.slice(last), start: last });
  return pieces;
}

/** 先頭 maxLines 行だけを返す。超えたら truncated が true (CN-14, CN-17) */
export function truncateLines(text: string, maxLines = 20): { text: string; truncated: boolean } {
  const lines = text.split("\n");
  if (lines.length <= maxLines) return { text, truncated: false };
  return { text: lines.slice(0, maxLines).join("\n"), truncated: true };
}

/** CN-15: heartbeat_at が 5 分より古ければ「止まっている」 */
export const CONDUCTOR_STALE_MS = 5 * 60_000;

export function isConductorStale(conductor: ConductorState | null | undefined, now: Date): boolean {
  if (!conductor?.heartbeat_at) return false;
  const t = Date.parse(conductor.heartbeat_at);
  return Number.isFinite(t) && now.getTime() - t > CONDUCTOR_STALE_MS;
}

/** 送ってからこの時間たっても Conductor に届いていなければ目立たせる */
export const DELIVERY_OVERDUE_MS = 3 * 60_000;

export type MessageDeliveryState = "delivered" | "failed" | "overdue" | "picked" | "sent";

/**
 * 伝言の配達の段階。delivered_at があれば届いた、delivery_failed_at があれば失敗、
 * どちらも無く created_at から DELIVERY_OVERDUE_MS たっていれば overdue、
 * picked_at があれば Hub が受け取った段階、無ければ送信済みだけ。
 * chat 発言は Conductor 自身の側の発言なので、picked_at と同じ時刻を届いた時刻として扱う呼び出し側が判断する。
 */
export function messageDeliveryState(
  item: {
    created_at: string;
    picked_at?: string | null;
    delivered_at?: string | null;
    delivery_failed_at?: string | null;
  },
  now: Date,
): MessageDeliveryState {
  if (item.delivery_failed_at) return "failed";
  if (item.delivered_at) return "delivered";
  const created = Date.parse(item.created_at);
  if (Number.isFinite(created) && now.getTime() - created > DELIVERY_OVERDUE_MS) return "overdue";
  if (item.picked_at) return "picked";
  return "sent";
}

/** CN-06 の書き込み入力。人間から Conductor への伝言だけ */
export interface ConsoleMessageCreate {
  action: ConsoleMessageAction;
  ref?: string | null;
  text?: string | null;
  /** CN-26: 画像の添付 (最大4枚、各1.5MBまで) */
  attachments?: ConsoleAttachmentInput[];
}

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

/** 控えの画面で読む状態。open は開いているもの、done は直近7日に済んだもの */
export type ConsoleAgendaListStatus = "open" | "done";

/** 控えの画面の1行 (Agenda.dc.html)。判断のカード (question_to_human) は含まない */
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

/** 控えの画面の読み取り。cursor は前回の next_cursor をそのまま渡す */
export interface ConsoleAgendaListQuery {
  status: ConsoleAgendaListStatus;
  cursor?: string | null;
}

/** 控えの画面の1ページ (30件)。続きがあれば next_cursor が付く */
export interface ConsoleAgendaListPage {
  items: ConsoleAgendaListItem[];
  next_cursor: string | null;
}

/** 控えの画面の1ページの件数 */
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
  executor_id: string;
  /** lease のエージェント (leases.agent_id)。古い Hub では届かない */
  agent_id?: string | null;
  /** lease の台 (leases.host_id)。台が決まらない lease と古い Hub では null / 無し */
  host_id?: string | null;
  project_id: string;
  task_id: string | null;
  status: string;
  external_ref: Record<string, unknown>;
  acquired_at: string;
  updated_at: string;
  latest_worker_status: string | null;
  /** 最新の worker.status の時刻 (CN-19 の「止まっている」判定の基準) */
  latest_worker_status_at: string | null;
  /** mod の見回りが送った「いまの作業の1行」(120字まで)。まだ送られていなければ null */
  activity_text: string | null;
  /** Worker が最後に動いた時刻 (mod の見回りが送る)。まだ送られていなければ null */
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

/** 成果物の画面の1行。タスクの題とプロジェクト、作った lease の実行先の名前を付ける */
export interface ConsoleArtifactListItem extends ConsoleArtifactBrief {
  task_title: string | null;
  project_id: string | null;
  executor_name: string | null;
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
  if (!cleaned) return null;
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
  description: string;
  /** Claude の契約枠の使用量 (mod が測って書く)。測っていなければ null */
  usage?: PoolUsage | null;
  active: number;
  created_at: string;
  updated_at: string;
}

/** Hub の executors の1件 (CN-23)。ssh_host を持つものは中継エージェントの接続の有無を付ける */
export interface ConsoleExecutorItem {
  id: string;
  kind: string;
  name: string;
  pool_id: string | null;
  capabilities: string[];
  max_concurrency: number | null;
  config: Record<string, unknown>;
  enabled: boolean;
  /** 優先の順 (小さいほど先に配る。登録で必須) */
  sort_order: number;
  active: number;
  created_at: string;
  updated_at: string;
  ssh_host: string | null;
  /** ssh_host を持たないものは null、持つものは接続中なら true、切れていれば false */
  agent_connected: boolean | null;
  /** この実行先のエージェントと台 (executors.agent_id / host_id)。古い Hub では届かない */
  agent_id?: string | null;
  host_id?: string | null;
}

/** Hub の agents の1件 (docs/design/agents-hosts.md)。active は active な lease の数 */
export interface ConsoleAgentItem {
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
  /** 組める台の id (agentFitHostIds の計算結果。台の並びのまま) */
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
  active: number;
  /** 鍵のある台の数 (鍵のラベルを持つ台) */
  key_host_count: number;
  /** 最後に使った時刻 (その提供先の lease の acquired_at の最大)。無ければ null */
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Hub の hosts の1件。active は Conductor の lease を除く active な lease の数 (台の空きに数えない) */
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
  /** 中継で入る台は接続中なら true、切れていれば false。入れ物を作る台は null */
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

/** task(id) の中身 (CN-23)。タスク本体と lease・artifact・直近のイベント */
export interface ConsoleTaskDetail {
  task: ConsoleTaskItem;
  leases: ConsoleLeaseItem[];
  artifacts: ConsoleArtifactItem[];
  events: ConsoleEventItem[];
}

/** executor(id) の中身 (CN-23)。実行先本体と active な lease・直近の出来事 */
export interface ConsoleExecutorDetail {
  executor: ConsoleExecutorItem;
  leases: ConsoleLeaseItem[];
  events: ConsoleEventItem[];
}

/** エージェントと台の詳細の経過の1件。閉じた lease のタスク名も出すため、lease の結びつきを付ける */
export interface ConsoleResourceEventItem extends ConsoleEventItem {
  task_title: string | null;
  agent_id: string | null;
  host_id: string | null;
  executor_id: string | null;
}

/** agent(id) の中身。エージェント本体と active な lease・経過 (新しい順、上限50件) */
export interface ConsoleAgentDetail {
  agent: ConsoleAgentItem;
  leases: ConsoleLeaseItem[];
  events: ConsoleResourceEventItem[];
}

/** host(id) の中身。台本体と active な lease (Conductor のものを含む)・経過 (新しい順、上限50件) */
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

/** CN-05 の読み取りをまとめた画面用のスナップショット。conversation と conductor は CN-18、projects / executors / pools は CN-23 で追加 */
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
  executors: ConsoleExecutorItem[];
  pools: ConsolePoolItem[];
  /** エージェントと台 (リソース画面)。古い Hub では届かない */
  agents?: ConsoleAgentItem[];
  hosts?: ConsoleHostItem[];
  /** API 提供先 (リソース画面)。古い Hub では届かない */
  providers?: ConsoleProviderItem[];
  /** Conductor を起こした回数 (イベント conductor.wake の route: submit)。古い Hub では届かない */
  conductor_wakes?: ConductorWakeStats;
  /** 記憶の見直しの答え待ち (open) の件数。左の一覧に出す。古い Hub では届かない */
  memory_review_count?: number;
  /** 開いている控え (判断のカード以外) の件数。左の一覧の「控え」に出す。古い Hub では届かない */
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

export interface ConsoleApiShape {
  summary(): Promise<SummaryResponse>;
  agenda(): Promise<ConsoleAgendaItem[]>;
  /** 控えの画面: 判断のカード以外の控えを状態ごとに30件ずつ返す */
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
  executors(): Promise<ConsoleExecutorItem[]>;
  pools(): Promise<ConsolePoolItem[]>;
  agents(): Promise<ConsoleAgentItem[]>;
  providers(): Promise<ConsoleProviderItem[]>;
  hosts(): Promise<ConsoleHostItem[]>;
  task(id: string): Promise<ConsoleTaskDetail>;
  executor(id: string): Promise<ConsoleExecutorDetail>;
  /** エージェントの詳細: 本体・active な lease・経過 (新しい順、上限50件) */
  agent(id: string): Promise<ConsoleAgentDetail>;
  /** 台の詳細: 本体・active な lease・経過 (新しい順、上限50件) */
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
  /** 実行先の使う／使わない・同時に動かせる数を変える。指定した項目だけ変え、無ければ断る */
  updateExecutorSettings(
    id: string,
    input: { enabled?: unknown; max_concurrency?: unknown },
  ): Promise<{ ok: boolean }>;
  /** 実行先の優先の順をまとめて保存する。渡された順に sort_order を振り直す */
  reorderExecutors(ids: string[]): Promise<{ ok: boolean }>;
  /** エージェントの優先の順をまとめて保存する。渡された順に sort_order を振り直す */
  reorderAgents(ids: string[]): Promise<{ ok: boolean }>;
  reorderProviders(ids: string[]): Promise<{ ok: boolean }>;
  /** 台の優先の順をまとめて保存する。渡された順に sort_order を振り直す */
  reorderHosts(ids: string[]): Promise<{ ok: boolean }>;
  /** エージェントの使う／使わない・同時に動かせる数を変える。指定した項目だけ変え、無ければ断る */
  updateAgentSettings(
    id: string,
    input: { enabled?: unknown; max_concurrency?: unknown },
  ): Promise<{ ok: boolean }>;
  updateProviderSettings(
    id: string,
    input: { enabled?: unknown; max_concurrency?: unknown },
  ): Promise<{ ok: boolean }>;
  /** 台の使う／使わない・同時に動かせる数を変える。指定した項目だけ変え、無ければ断る */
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
  /** Conductor の台の中継エージェントに起動 (start) か終了 (stop) を頼む (POST /v1/console/conductor/power と同じ) */
  conductorPower(action: "start" | "stop"): Promise<ConsoleConductorPowerResult>;
}

/** agenda の options の検証 (CN-07)。文字列の配列だけを受け付ける */
export function validateAgendaOptions(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return ["options: 配列でなければならない"];
  const errors: string[] = [];
  value.forEach((item, i) => {
    if (typeof item !== "string" || item.length === 0) {
      errors.push(`options[${i}]: 空でない文字列でなければならない`);
    }
  });
  return errors;
}

export function parseAgendaOptions(value: unknown): string[] {
  return validateAgendaOptions(value).length === 0 && Array.isArray(value) ? value : [];
}

/** CN-29: question_to_human の判断は選択肢が2〜4個要る。問題があれば理由を返す */
export function validateQuestionOptions(kind: unknown, options: unknown): string[] {
  if (kind !== "question_to_human") return [];
  if (!Array.isArray(options) || options.length < 2) {
    return ["options: question_to_human には選択肢が2個以上要る"];
  }
  if (options.length > 4) {
    return ["options: question_to_human の選択肢は4個まで"];
  }
  return [];
}

export function validateAttachmentInputs(attachments: unknown, errors: string[]): void {
  if (attachments === undefined) return;
  if (!Array.isArray(attachments)) {
    errors.push("$.attachments: 配列でなければならない");
    return;
  }
  if (attachments.length > MAX_ATTACHMENTS_PER_MESSAGE)
    errors.push(`$.attachments: ${MAX_ATTACHMENTS_PER_MESSAGE} 件まで`);
  attachments.forEach((a, i) => {
    const att = a as { mime?: unknown; data_base64?: unknown } | null;
    if (typeof att !== "object" || att === null) {
      errors.push(`$.attachments[${i}]: オブジェクトでなければならない`);
      return;
    }
    if (typeof att.mime !== "string" || !att.mime.startsWith("image/"))
      errors.push(`$.attachments[${i}].mime: image/* でなければならない`);
    if (typeof att.data_base64 !== "string" || att.data_base64.length === 0)
      errors.push(`$.attachments[${i}].data_base64: 空でない文字列でなければならない`);
    else if (base64ByteLength(att.data_base64) > MAX_ATTACHMENT_BYTES)
      errors.push(`$.attachments[${i}]: 1.5MB を超えている`);
  });
}

/** CN-06 の伝言入力の検証。問題があれば理由の配列を返す */
export function validateConsoleMessageCreate(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return ["$: オブジェクトでなければならない"];
  }
  const input = value as Record<string, unknown>;
  const errors: string[] = [];
  if (
    typeof input.action !== "string" ||
    !(CONSOLE_MESSAGE_ACTIONS as readonly string[]).includes(input.action)
  ) {
    errors.push(`$.action: ${CONSOLE_MESSAGE_ACTIONS.join(" / ")} のいずれかでなければならない`);
    return errors;
  }
  const ref = input.ref;
  if (ref !== undefined && ref !== null && (typeof ref !== "string" || ref.length === 0)) {
    errors.push("$.ref: 空でない文字列でなければならない");
  }
  const text = input.text;
  if (text !== undefined && text !== null && typeof text !== "string") {
    errors.push("$.text: 文字列でなければならない");
  }
  if (input.source !== undefined && input.source !== "console") {
    errors.push('$.source: Console からの伝言は "console" でなければならない');
  }
  // answer は agenda への回答なので ref と text が要る。note は自由な一言なので text が要る。
  // go / stop / check / retry は対象の行から送るので ref が要る。
  if (
    input.action === "answer" ||
    input.action === "go" ||
    input.action === "stop" ||
    input.action === "check" ||
    input.action === "retry"
  ) {
    if (typeof ref !== "string" || ref.length === 0)
      errors.push("$.ref: この action には ref が要る");
  }
  // CN-26: 添付は最大4枚、各1.5MBまで。大きさの最終判定は Hub が実バイトで行う
  const attachments = input.attachments;
  validateAttachmentInputs(attachments, errors);
  if (input.action === "answer") {
    if (typeof text !== "string" || text.length === 0)
      errors.push("$.text: この action には text が要る");
  }
  if (input.action === "note") {
    // CN-26: 画像だけの伝言も送れる
    const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
    if ((typeof text !== "string" || text.length === 0) && !hasAttachments)
      errors.push("$.text: この action には text が要る");
  }
  return errors;
}

const CON_ID_RE = /^con_[0-9a-f]{16}$/;

/** source の検証 (CN-18) */
export function validateConsoleMessageSource(value: unknown): string[] {
  return typeof value === "string" && (CONSOLE_MESSAGE_SOURCES as readonly string[]).includes(value)
    ? []
    : [`$.source: ${CONSOLE_MESSAGE_SOURCES.join(" / ")} のいずれかでなければならない`];
}

/** CN-13 の返事入力の検証。text は原文のまま、空でないこと */
export function validateConsoleReplyCreate(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return ["$: オブジェクトでなければならない"];
  }
  const input = value as Record<string, unknown>;
  const errors: string[] = [];
  if (typeof input.text !== "string" || input.text.length === 0) {
    errors.push("$.text: 空でない文字列でなければならない");
  }
  if (
    input.in_reply_to !== undefined &&
    input.in_reply_to !== null &&
    (typeof input.in_reply_to !== "string" || !CON_ID_RE.test(input.in_reply_to))
  ) {
    errors.push("$.in_reply_to: con_ + 16進16桁でなければならない");
  }
  if (
    input.turn_id !== undefined &&
    input.turn_id !== null &&
    (typeof input.turn_id !== "string" || input.turn_id.length === 0)
  ) {
    errors.push("$.turn_id: 空でない文字列でなければならない");
  }
  validateAttachmentInputs(input.attachments, errors);
  return errors;
}

/** CN-16 の chat 発言入力の検証。source は chat 固定で text が要る */
export function validateConsoleChatMessageCreate(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return ["$: オブジェクトでなければならない"];
  }
  const input = value as Record<string, unknown>;
  const errors: string[] = [];
  if (input.source !== "chat") errors.push('$.source: "chat" でなければならない');
  if (typeof input.text !== "string" || input.text.length === 0) {
    errors.push("$.text: 空でない文字列でなければならない");
  }
  if (
    input.action !== undefined &&
    (typeof input.action !== "string" ||
      !(CONSOLE_MESSAGE_ACTIONS as readonly string[]).includes(input.action))
  ) {
    errors.push(`$.action: ${CONSOLE_MESSAGE_ACTIONS.join(" / ")} のいずれかでなければならない`);
  }
  if (
    input.ref !== undefined &&
    input.ref !== null &&
    (typeof input.ref !== "string" || input.ref.length === 0)
  ) {
    errors.push("$.ref: 空でない文字列でなければならない");
  }
  return errors;
}

/** CN-15 の様子の更新入力の検証 */
export function validateConductorStateUpdate(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return ["$: オブジェクトでなければならない"];
  }
  const input = value as Record<string, unknown>;
  const errors: string[] = [];
  if (input.state !== "working" && input.state !== "idle") {
    errors.push("$.state: working / idle のいずれかでなければならない");
  }
  for (const key of [
    "session_id",
    "turn_started_at",
    "turn_completed_at",
    "heartbeat_at",
    "usage_limit_until",
  ] as const) {
    const v = input[key];
    if (v !== undefined && v !== null && (typeof v !== "string" || v.length === 0)) {
      errors.push(`$.${key}: 空でない文字列でなければならない`);
    }
  }
  return errors;
}

/** CN-19: 最後の変化から30分以上変化が無いものを「止まっている」とする */
export const STALLED_AFTER_MS = 30 * 60_000;

export function isStalled(updatedAt: string, now: Date): boolean {
  const t = Date.parse(updatedAt);
  return Number.isFinite(t) && now.getTime() - t >= STALLED_AFTER_MS;
}

/** CN-04 (2) の判断待ちに当たるタスクか (status が waiting で data.waiting_on が human) */
export function isWaitingOnHuman(task: ConsoleTaskItem): boolean {
  return task.status === "waiting" && task.data?.waiting_on === "human";
}

/**
 * 「あなた待ち」の作業の節に載せるタスク。入口・タブの数 (consoleCounts) と
 * 一覧 (Console の view model) は、どちらもこの1つの選び方で snapshot.tasks から選ぶ。
 * 親子 (parent_id)・プロジェクト・表示の絞り込みなど、ほかの条件はかけない
 */
export function waitingOnHumanTasks(tasks: readonly ConsoleTaskItem[]): ConsoleTaskItem[] {
  return tasks.filter(isWaitingOnHuman);
}

/** CN-21: 判断待ちの要約 (data.summary) の上限 */
export const WAITING_SUMMARY_MAX_LENGTH = 100;

/** CN-21: タスクの data.summary。文字列でなければ null */
export function taskSummary(data: Record<string, unknown> | null | undefined): string | null {
  const summary = data?.summary;
  return typeof summary === "string" && summary.length > 0 ? summary : null;
}

/** CN-21: waiting_on が human のタスクは data.summary (100 字以内の要約) が要る。問題があれば理由を返す */
export function validateTaskWaitingSummary(task: {
  data?: Record<string, unknown> | null;
}): string[] {
  if (task.data?.waiting_on !== "human") return [];
  const summary = task.data?.summary;
  if (typeof summary !== "string" || summary.trim().length === 0) {
    return ["data.summary: 判断待ちのタスクには何を決めてほしいかの要約が要る"];
  }
  if ([...summary].length > WAITING_SUMMARY_MAX_LENGTH) {
    return [`data.summary: 要約は ${WAITING_SUMMARY_MAX_LENGTH} 字以内にしてください`];
  }
  return [];
}

/** data.after_task は条件待ち (waiting_on: condition) の中でしか読まれないので、それ以外に付けたら断る。問題があれば理由を返す */
export function validateAfterTask(data: Record<string, unknown> | null | undefined): string[] {
  if (!data?.after_task || data.waiting_on === "condition") return [];
  return [
    "data.after_task: 別のタスクの済みを待つなら data.waiting_on を condition にし、data.condition に条件を書く (condition でないと after_task は読まれず、未着手として配るよう起こされる)",
  ];
}

/** 判断待ちで人間にしてほしいことの1行 (data.human_action)。文字列でなければ null */
export function taskHumanAction(data: Record<string, unknown> | null | undefined): string | null {
  const action = data?.human_action;
  return typeof action === "string" && action.trim().length > 0 ? action : null;
}

/** 人間にしかできない理由の1行 (data.why_human)。文字列でなければ null */
export function taskWhyHuman(data: Record<string, unknown> | null | undefined): string | null {
  const why = data?.why_human;
  return typeof why === "string" && why.trim().length > 0 ? why : null;
}

/**
 * 人がどこで作業するかのチップの文 (data.human_where)。
 * "browser" は「ブラウザ／SSH で」、"machine" は「マシンの前で」。
 * 作業の文 (human_action) が「場所 で…」で始まれば場所を前に付ける
 * (例:「作業機・ ブラウザ／SSH で」)。human_where が無ければ null
 */
export function taskHumanWhereLabel(
  data: Record<string, unknown> | null | undefined,
  text?: string | null,
): string | null {
  const where = data?.human_where;
  if (typeof where !== "string" || where.trim().length === 0) return null;
  const how =
    where === "browser" ? "ブラウザ／SSH で" : where === "machine" ? "マシンの前で" : where.trim();
  const place = text?.match(/^([^\s、。・]{1,24}) で/)?.[1];
  return place ? `${place}・ ${how}` : how;
}

/** PR の artifact の ref (owner/repo#123) から番号を取る */
function prNumberOf(ref: string): string | null {
  return ref.match(/#(\d+)$/)?.[1] ?? null;
}

/**
 * タスクがいま何を待っているかの1行。状態のラベル (レビュー・待ち) だけでは誰の何を待つのか分からないため、
 * 担当の Worker と PR から言葉にする。workerName は動いている lease の実行先の名前
 */
export function taskNowLine(
  task: Pick<ConsoleTaskItem, "status" | "data">,
  leases: readonly Pick<ConsoleLeaseItem, "status">[],
  artifacts: readonly Pick<ConsoleArtifactItem, "kind" | "ref" | "state">[],
  workerName: string | null,
): string {
  const working = leases.some((l) => l.status === "active");
  const openPrs = artifacts
    .filter((a) => a.kind === "pr" && a.state !== "merged" && a.state !== "closed")
    .map((a) => prNumberOf(a.ref))
    .filter((n): n is string => n !== null);
  const prs = openPrs.map((n) => `#${n}`).join("・");
  switch (task.status) {
    case "deploy_waiting":
      return "本番へのデプロイ待ちです（Conductor が出します）";
    case "done":
      return "完了しています";
    case "cancelled":
      return "取りやめました";
    case "review":
      if (prs) return `PR ${prs} のマージ待ちです${working ? "" : "（Worker の作業は済み）"}`;
      return "あなたのレビュー待ちです";
    case "waiting": {
      const action = taskHumanAction(task.data);
      return action ? `あなた待ち: ${action}` : "人の返事か、外の出来事を待っています";
    }
    case "interrupted":
      return "Worker が済まずに外れました（Conductor が次を決めます）";
  }
  if (working) return `${workerName ?? "Worker"} が作業しています`;
  if (task.status === "in_progress") return "担当の Worker はいません（閉じています）";
  return "まだ誰も手を付けていません";
}

// マージは人間が行うが、それは PR の欄で知らせるので作業待ちにはしない
const MERGE_ONLY_ACTION = /マージ|merge/i;
// Conductor におすすめがあるなら、人間に選ばせず自分で決めて進める
const RECOMMENDATION = /おすすめ|オススメ|推奨|recommend/i;
const RECOMMENDED_ERROR =
  "おすすめがあるものは人間に回さない。Conductor が決めて進め、報告に「こう決めた」と書く";
// 選ぶ・決める・可否を返すのは判断なので、作業 (waiting_on: human) ではなく判断のカードで聞く
const DECISION_REQUEST =
  /よいか|良いか|いいか|どちら|どれに|選ん|選ぶ|選択|決め|可否|返事|返答|合意|承認|判断/;

/**
 * waiting_on: human は、人間の手でしかできない作業 (ログイン・実機の操作など) を待つためのもの。
 * 判断 (選ぶ・決める・可否を返す) は判断のカード (question_to_human) で出すので、ここでは断る。
 * 作業待ちは人間の時間を奪う一番重い行為なので、人間にしかできない理由 (data.why_human) を求め、
 * マージ待ちとおすすめのあるものも認めない。問題があれば理由を返す
 */
export function validateHumanAction(
  data: Record<string, unknown> | null | undefined,
  now: Date = new Date(),
): string[] {
  if (data?.waiting_on !== "human") return [];
  const action = taskHumanAction(data);
  if (!action) {
    return [
      "data.human_action: waiting_on を human にするなら、人間にしてほしい作業を1行で書く。人間の作業でなければ human にしない",
    ];
  }
  if (action.includes("\n")) return ["data.human_action: してほしい作業は1行で書く"];
  if (MERGE_ONLY_ACTION.test(action)) {
    return [
      "data.human_action: マージを待つだけのものは作業待ちにしない (マージは PR の欄で人間に知らせる)",
    ];
  }
  if (DECISION_REQUEST.test(action)) {
    return [
      "data.human_action: 選ぶ・決める・可否を返すのは判断なので作業待ちにしない。判断のカード (question_to_human) で聞く",
    ];
  }
  const why = data.why_human;
  if (typeof why !== "string" || why.trim().length === 0) {
    return [
      "data.why_human: 作業待ちにするなら、人間にしかできない理由を1行で書く (人がその場で通す認証、人の手でしかできない操作など)。書けないなら Conductor が進める",
    ];
  }
  const texts = [action, why, data.summary].filter((t): t is string => typeof t === "string");
  if (texts.some((t) => RECOMMENDATION.test(t))) return [`data: ${RECOMMENDED_ERROR}`];
  const where = data.human_where ?? "machine";
  if (where !== "browser" && where !== "machine") {
    return [
      'data.human_where: "browser"（ブラウザか SSH だけでできる）か "machine"（マシンの前でしかできない）を書く',
    ];
  }
  if (where === "machine" && !isHumanAtMachineHour(now)) {
    return [
      `data.human_where: 人間がマシンの前にいるのは日本時間 ${HUMAN_AT_MACHINE_FROM_JST_HOUR}〜24 時だけ。マシンの前の作業は人の手を使わない道を Worker に探させ、無ければ agenda の followup に due_at を ${HUMAN_AT_MACHINE_FROM_JST_HOUR} 時で置き、その時に頼む。ブラウザか SSH だけでできるなら human_where: "browser" を書く`,
    ];
  }
  return [];
}

// 人間は日中どのマシンの前にもおらず、ブラウザと SSH しか使えない (mem_e076961a796a4b4c)
export const HUMAN_AT_MACHINE_FROM_JST_HOUR = 19;

/** 日本時間で、人間にマシンの前の作業を頼める時間帯か */
export function isHumanAtMachineHour(now: Date): boolean {
  return new Date(now.getTime() + 9 * 60 * 60_000).getUTCHours() >= HUMAN_AT_MACHINE_FROM_JST_HOUR;
}

/** 判断のカード (question_to_human) も、おすすめのある問いは出させない */
export function validateHumanQuestion(input: {
  kind: string;
  content: string;
  options?: readonly string[] | null;
}): string[] {
  if (input.kind !== "question_to_human") return [];
  const texts = [input.content, ...(input.options ?? [])];
  if (texts.some((t) => RECOMMENDATION.test(t))) return [`question_to_human: ${RECOMMENDED_ERROR}`];
  return [];
}

/** CN-19: 「止まっている」は active な lease を持つタスクだけに付け、その lease の最新の worker.status から30分以上変化が無いものとする */
export function isTaskStalled(
  task: ConsoleTaskItem,
  leases: ConsoleLeaseItem[],
  now: Date,
): boolean {
  const lease = leases.find((l) => l.task_id === task.id && l.status === "active");
  if (!lease) return false;
  // 状態が working のまま変わらなくても、いまの作業の1行が動いていれば止まっていない (CI 待ちなど)
  // worker.status がまだ無い lease は、lease の取得時刻を最後の変化として扱う
  const times = [lease.latest_worker_status_at ?? lease.acquired_at, lease.last_activity_at]
    .filter((t): t is string => typeof t === "string")
    .map((t) => Date.parse(t))
    .filter((t) => Number.isFinite(t));
  if (times.length === 0) return false;
  return isStalled(new Date(Math.max(...times)).toISOString(), now);
}

/** そのタスクの active な lease (CN-21 のボタンの有無に使う) */
export function activeLeaseForTask(
  task: ConsoleTaskItem,
  leases: ConsoleLeaseItem[],
): ConsoleLeaseItem | undefined {
  return leases.find((l) => l.task_id === task.id && l.status === "active");
}

export interface ConsoleCounts {
  waiting: number;
  running: number;
}

/** 帯の数 (CN-19)。判断待ち = open の question_to_human + human 待ちのタスク、稼働中 = active な lease の数 */
export function consoleCounts(snapshot: ConsoleSnapshot): ConsoleCounts {
  const questions = snapshot.agenda.filter(
    (a) => a.status === "open" && a.kind === "question_to_human",
  ).length;
  const waitingTasks = waitingOnHumanTasks(snapshot.tasks).length;
  return {
    // マージ可の PR は作業パネルのレビュー待ちに出すので、あなた待ちには数えない
    waiting: questions + waitingTasks,
    running: snapshot.leases.filter((l) => l.status === "active").length,
  };
}

/** CN-20: タスクの状態の日本語の名前。表に無い値はそのまま出す */
export const TASK_STATUS_LABELS: Record<string, string> = {
  open: "未着手",
  in_progress: "進行中",
  waiting: "待ち",
  review: "レビュー",
  deploy_waiting: "デプロイ待ち",
  done: "完了",
  interrupted: "中断",
  cancelled: "取り消し",
};

export function taskStatusLabel(status: string): string {
  return TASK_STATUS_LABELS[status] ?? status;
}

/** CN-20: worker.status の日本語の名前。表に無い値はそのまま出す */
export const WORKER_STATUS_LABELS: Record<string, string> = {
  working: "作業中",
  needs_input: "入力待ち",
  usage_limited: "使用量の上限",
  finished: "完了",
  failed: "失敗",
};

export function workerStatusLabel(status: string): string {
  return WORKER_STATUS_LABELS[status] ?? status;
}

/** 「最近」タブの1件の見た目。アイコンと色の組は ui 側の部品に対応する */
export type RecentEventTone = "green" | "red" | "amber" | "blue" | "gray" | "violet";
export type RecentEventIcon =
  | "check"
  | "x"
  | "input"
  | "working"
  | "limit"
  | "start"
  | "release"
  | "repo"
  | "pr"
  | "send"
  | "info";
export interface RecentEventView {
  tone: RecentEventTone;
  icon: RecentEventIcon;
  title: string;
  /** 実行先や理由などの補足。無ければ null */
  desc: string | null;
  taskId: string | null;
  projectId: string | null;
  /** 外部リンク (PR など。タスクリンクが無いときの行き先) */
  href: string | null;
}

const payloadString = (payload: Record<string, unknown>, key: string): string | null => {
  const v = payload[key];
  return typeof v === "string" && v !== "" ? v : null;
};

/**
 * CN-22: 出来事は種類の文字列や JSON でなく、アイコンつきの人間の文で出す。
 * 「最近」タブ用に、出来事を「何が・どうなった」+ 実行先/理由へ翻訳する。
 * タスクと実行先はスナップショットから引く (リース解放後はリースが残らない
 * ことがあるので、引けない場合は文だけにする)。
 */
/** lease を返した理由 (exec-tools が書く) を人の言葉にする */
export function leaseReleaseReasonText(reason: string): string {
  if (reason === "closed") return "作業を終えて閉じました";
  if (reason === "stopped") return "済む前に止めて閉じました";
  if (reason === "cancelled") return "取り消しました";
  if (reason === "reassigned") return "同じ Worker に次のタスクを渡しました";
  const [code, ...rest] = reason.split(": ");
  const detail = rest.join(": ");
  if (code === "start_failed") return `起動に失敗しました: ${detail}`;
  if (code === "assign_failed") return `次のタスクを渡せませんでした: ${detail}`;
  if (code === "unity_slots_full") return "Unity の枠がいっぱいで始めませんでした";
  if (code === "needs_input" && detail) return detail;
  return `理由: ${reason}`;
}

/** 手を止めた Worker の報告が済み以外 (needs_input・blocked) なら、完了ではなく返事待ちとして見せる */
export function shownWorkerState(state: string, reportStatus: string | null | undefined): string {
  if (state === "finished" && reportStatus && reportStatus !== "done") return "needs_input";
  return state;
}

/** withinTask はタスクの画面の経過用。タスク名を繰り返さず、担当の名前で始める */
export function describeRecentEvent(
  ev: ConsoleEventItem,
  snapshot: ConsoleSnapshot,
  opts: { withinTask?: boolean } = {},
): RecentEventView {
  const task = ev.task_id ? (snapshot.tasks.find((t) => t.id === ev.task_id) ?? null) : null;
  const lease = ev.lease_id ? (snapshot.leases.find((l) => l.id === ev.lease_id) ?? null) : null;
  const executorId = lease?.executor_id ?? payloadString(ev.payload, "executor_id");
  const executor = executorId
    ? (snapshot.executors.find((e) => e.id === executorId) ?? null)
    : null;
  const projectId =
    task?.project_id ?? lease?.project_id ?? payloadString(ev.payload, "project_id");
  const base = { taskId: task?.id ?? null, projectId, href: null as string | null };
  const executorName = executor ? executor.name : null;
  const taskName = opts.withinTask
    ? `${executorName ?? "Worker"} が`
    : task
      ? `「${task.title}」`
      : "タスク";
  const where = opts.withinTask ? null : executorName;

  if (ev.type === "worker.status") {
    const state = shownWorkerState(
      payloadString(ev.payload, "state") ?? payloadString(ev.payload, "status") ?? "",
      payloadString(ev.payload, "report_status"),
    );
    switch (state) {
      case "finished":
        return {
          ...base,
          tone: "green",
          icon: "check",
          title: `${taskName}完了`,
          desc: where,
        };
      case "failed":
        return { ...base, tone: "red", icon: "x", title: `${taskName}失敗`, desc: where };
      case "needs_input":
        return {
          ...base,
          tone: "amber",
          icon: "input",
          title: `${taskName}入力待ち`,
          desc: where,
        };
      case "usage_limited":
        return {
          ...base,
          tone: "amber",
          icon: "limit",
          title: `${taskName}利用上限`,
          desc: where,
        };
      case "working":
        return {
          ...base,
          tone: "blue",
          icon: "working",
          title: `${taskName}作業中`,
          desc: where,
        };
      default:
        return {
          ...base,
          tone: "gray",
          icon: "info",
          title: `Worker: ${workerStatusLabel(state)}`,
          desc: where,
        };
    }
  }
  if (ev.type === "task.status") {
    const to = payloadString(ev.payload, "to") ?? "";
    const from = payloadString(ev.payload, "from");
    const label = taskStatusLabel(to);
    const look: Record<string, [RecentEventTone, RecentEventIcon]> = {
      done: ["green", "check"],
      cancelled: ["gray", "x"],
      review: ["violet", "pr"],
      waiting: ["amber", "input"],
      in_progress: ["blue", "start"],
    };
    const [tone, icon] = look[to] ?? ["gray", "info"];
    return {
      ...base,
      tone,
      icon,
      title: opts.withinTask ? `「${label}」になった` : `${taskName}「${label}」に`,
      desc: from ? `${taskStatusLabel(from)} → ${label}` : null,
    };
  }
  if (ev.type === "lease.watch") {
    // mod の見張りが Worker の止まりに取った手。detail は動かなかった長さや届かなかった理由
    const look: Record<string, [RecentEventTone, RecentEventIcon, string]> = {
      nudge: ["amber", "send", "見張りが急かした"],
      nudge_failed: ["red", "x", "見張りの急かしが届かなかった"],
      wake: ["amber", "info", "見張りが Conductor を起こした"],
      ask_deliverable: ["amber", "send", "見張りが成果物の URL を求めた"],
    };
    const [tone, icon, label] = look[payloadString(ev.payload, "action") ?? ""] ?? [
      "gray",
      "info",
      "見張りが動いた",
    ];
    return {
      ...base,
      tone,
      icon,
      title: opts.withinTask ? label : `${taskName}${label}`,
      desc: payloadString(ev.payload, "detail") ?? where,
    };
  }
  if (ev.type === "lease.acquired") {
    return {
      ...base,
      tone: "blue",
      icon: "start",
      title: `${taskName}開始`,
      desc: where,
    };
  }
  if (ev.type === "lease.released") {
    const reason = payloadString(ev.payload, "reason");
    return {
      ...base,
      tone: "gray",
      icon: "release",
      title: opts.withinTask ? `${executorName ?? "Worker"} を閉じた` : `${taskName}閉じた`,
      desc: reason ? leaseReleaseReasonText(reason) : where,
    };
  }
  if (ev.type === "project.repo_changed") {
    const to = payloadString(ev.payload, "to") ?? payloadString(ev.payload, "repo");
    const from = payloadString(ev.payload, "from");
    return {
      ...base,
      tone: "violet",
      icon: "repo",
      title: "リポジトリ変更",
      desc: from && to && from !== to ? `${from} → ${to}` : (to ?? null),
    };
  }
  if (ev.type === "artifact" || ev.type === "pr.ci") {
    const kind = payloadString(ev.payload, "kind");
    const ref = payloadString(ev.payload, "ref");
    const to = payloadString(ev.payload, "to");
    const from = payloadString(ev.payload, "from");
    // プロジェクトは ref の repo からも引く (GitHub 由来は task_id が無い)
    const repo = ref?.split("#")[0] ?? null;
    const byRepo = repo ? (snapshot.projects.find((p) => p.repo === repo) ?? null) : null;
    const prMatch = ref?.match(/^(.+)#(\d+)$/) ?? null;
    const prRepo = prMatch?.[1] ?? null;
    const prNum = prMatch?.[2] ?? null;
    const href = prRepo && prNum ? `https://github.com/${prRepo}/pull/${prNum}` : null;
    const withProject = { ...base, projectId: base.projectId ?? byRepo?.id ?? null, href };
    // プロジェクトが引ける PR は番号だけで十分 (チップに名前が出る)
    const prLabel = prNum
      ? withProject.projectId
        ? `PR #${prNum}`
        : `PR ${prRepo?.split("/").pop() ?? ""}#${prNum}`
      : `PR ${ref ?? ""}`;
    if (ev.type === "pr.ci") {
      return {
        ...withProject,
        tone: "green",
        icon: "check",
        title: `${prLabel} CI 通過`,
        desc: null,
      };
    }
    if (kind === "pr" && ref) {
      switch (to) {
        case "merged":
          return {
            ...withProject,
            tone: "violet",
            icon: "pr",
            title: `${prLabel} マージ`,
            desc: null,
          };
        case "approved":
          return {
            ...withProject,
            tone: "green",
            icon: "check",
            title: `${prLabel} 承認`,
            desc: null,
          };
        case "changes_requested":
          return {
            ...withProject,
            tone: "amber",
            icon: "input",
            title: `${prLabel} 変更依頼`,
            desc: null,
          };
        case "closed":
          return {
            ...withProject,
            tone: "gray",
            icon: "x",
            title: `${prLabel} 終了`,
            desc: null,
          };
        case "draft":
          return {
            ...withProject,
            tone: "gray",
            icon: "pr",
            title: `${prLabel} 下書き`,
            desc: null,
          };
        case "open":
          return {
            ...withProject,
            tone: "blue",
            icon: "pr",
            title: from ? `${prLabel} 再開` : `${prLabel} 作成`,
            desc: null,
          };
        default:
          return {
            ...withProject,
            tone: "gray",
            icon: "pr",
            title: `${prLabel} 状態変更`,
            desc: to ?? null,
          };
      }
    }
    return {
      ...withProject,
      tone: "gray",
      icon: "pr",
      title: ref ? `成果物 ${ref} 更新` : "成果物 更新",
      desc: kind ?? null,
    };
  }
  if (ev.type === "console.delivery_failed") {
    const attempts = ev.payload.attempts;
    return {
      ...base,
      tone: "red",
      icon: "send",
      title: "配信失敗",
      desc: typeof attempts === "number" ? `${attempts}回試行` : null,
    };
  }
  if (ev.type === "hub.deployed") {
    const text = payloadString(ev.payload, "text") ?? payloadString(ev.payload, "message");
    return { ...base, tone: "gray", icon: "info", title: "デプロイ", desc: text };
  }
  const text = payloadString(ev.payload, "text") ?? payloadString(ev.payload, "message");
  return { ...base, tone: "gray", icon: "info", title: text ?? ev.type, desc: where };
}

/** CN-22: 機械の出来事 (relay.* / ssh.*) か */
export function isMachineEvent(event: ConsoleEventItem): boolean {
  return event.type.startsWith("relay.") || event.type.startsWith("ssh.");
}

function workerStatusValue(event: ConsoleEventItem): string {
  const state = event.payload?.state;
  if (typeof state !== "string") return JSON.stringify(event.payload ?? {});
  const report = event.payload?.report_status;
  return shownWorkerState(state, typeof report === "string" ? report : null);
}

const STATUS_ROW_STATES = new Set([
  "review",
  "waiting",
  "deploy_waiting",
  "done",
  "cancelled",
  "interrupted",
]);

/**
 * タスクの経過 (新しい順) のいちばん上を全体の状態に揃える。状態の変化の出来事が無い (古いタスク)、
 * または最新でないときは、いまの状態の行を上に足す。進行中と未着手は Worker の経過がそのまま状態を示す
 */
export function withCurrentStatusRow(
  task: Pick<ConsoleTaskItem, "id" | "status" | "updated_at">,
  events: ConsoleEventItem[],
): ConsoleEventItem[] {
  if (!STATUS_ROW_STATES.has(task.status)) return events;
  const top = events[0];
  if (top?.type === "task.status" && top.payload?.to === task.status) return events;
  const at = top && top.created_at > task.updated_at ? top.created_at : task.updated_at;
  const row: ConsoleEventItem = {
    seq: -1,
    task_id: task.id,
    lease_id: null,
    type: "task.status",
    payload: { to: task.status },
    created_at: at,
  };
  return [row, ...events];
}

/** CN-22: 機械の出来事と、直前と同じ値の worker.status を除く */
export function filterConsoleEvents(events: ConsoleEventItem[]): ConsoleEventItem[] {
  const out: ConsoleEventItem[] = [];
  for (const event of events) {
    if (isMachineEvent(event)) continue;
    if (event.type === "worker.status") {
      const prev = out[out.length - 1];
      if (prev?.type === "worker.status" && workerStatusValue(prev) === workerStatusValue(event)) {
        continue;
      }
    }
    out.push(event);
  }
  return out;
}

/** CN-22: payload を1行に縮めて120字で切る */
export function formatEventPayload(payload: Record<string, unknown>, max = 120): string {
  const oneLine = JSON.stringify(payload ?? {}).replace(/\s+/g, " ");
  return oneLine.length > max ? oneLine.slice(0, max) : oneLine;
}

/** CN-23: URL の # で開いているもの */
export type ConsoleRoute =
  | { kind: "conductor"; messageId?: string }
  | { kind: "project"; projectId: string }
  | { kind: "project-none" }
  | { kind: "task"; taskId: string }
  | { kind: "resources" }
  | { kind: "agent"; agentId: string }
  | { kind: "host"; hostId: string }
  | { kind: "resource"; executorId: string }
  | { kind: "memory" }
  | { kind: "agenda" }
  | { kind: "artifacts" };

/** CN-23: # を読む。空と未知のものは最初に開く Conductor にする */
export function parseRoute(hash: string): ConsoleRoute {
  const h = hash.replace(/^#/, "");
  if (h === "/projects/none") return { kind: "project-none" };
  const project = /^\/projects\/(.+)$/.exec(h);
  if (project) return { kind: "project", projectId: decodeURIComponent(project[1] ?? "") };
  const task = /^\/tasks\/(.+)$/.exec(h);
  if (task) return { kind: "task", taskId: decodeURIComponent(task[1] ?? "") };
  if (h === "/resources") return { kind: "resources" };
  const agent = /^\/resources\/agents\/(.+)$/.exec(h);
  if (agent) return { kind: "agent", agentId: decodeURIComponent(agent[1] ?? "") };
  const host = /^\/resources\/hosts\/(.+)$/.exec(h);
  if (host) return { kind: "host", hostId: decodeURIComponent(host[1] ?? "") };
  const resource = /^\/resources\/(.+)$/.exec(h);
  if (resource) return { kind: "resource", executorId: decodeURIComponent(resource[1] ?? "") };
  if (h === "/memory") return { kind: "memory" };
  if (h === "/agenda") return { kind: "agenda" };
  if (h === "/artifacts") return { kind: "artifacts" };
  const message = /^\/conductor\?(?:.*&)?message=([^&]+)/.exec(h);
  if (message) return { kind: "conductor", messageId: decodeURIComponent(message[1] ?? "") };
  return { kind: "conductor" };
}

/** CN-23: route から # を作る (parseRoute と往復する) */
export function routeHash(route: ConsoleRoute): string {
  switch (route.kind) {
    case "conductor":
      return route.messageId
        ? `#/conductor?message=${encodeURIComponent(route.messageId)}`
        : "#/conductor";
    case "project":
      return `#/projects/${encodeURIComponent(route.projectId)}`;
    case "project-none":
      return "#/projects/none";
    case "task":
      return `#/tasks/${encodeURIComponent(route.taskId)}`;
    case "resources":
      return "#/resources";
    case "agent":
      return `#/resources/agents/${encodeURIComponent(route.agentId)}`;
    case "host":
      return `#/resources/hosts/${encodeURIComponent(route.hostId)}`;
    case "resource":
      return `#/resources/${encodeURIComponent(route.executorId)}`;
    case "memory":
      return "#/memory";
    case "agenda":
      return "#/agenda";
    case "artifacts":
      return "#/artifacts";
  }
}
