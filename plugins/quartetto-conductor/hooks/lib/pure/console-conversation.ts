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
