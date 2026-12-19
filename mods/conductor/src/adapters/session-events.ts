// list_events の返り値を読む (claude-cloud・claude-local で共通)。
// 実物は { data: [{ created_at, assistant | result | user: { internal_anthropic_catchall: … } }] } の形で、
// 本文は assistant なら message.content の text ブロック、result なら result の文字列にある。
import type { ExecStatus, PublishedArtifact } from "@quartetto/core/pure/worker";

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/** 発言の配列。配列そのもの・data・events のどれでも読む */
export function eventList(events: unknown): Record<string, unknown>[] {
  const record = asRecord(events);
  const list: unknown[] = Array.isArray(events)
    ? events
    : Array.isArray(record.data)
      ? record.data
      : Array.isArray(record.events)
        ? record.events
        : [];
  return list.map(asRecord);
}

function inner(ev: Record<string, unknown>, kind: string): Record<string, unknown> {
  const outer = asRecord(ev[kind]);
  return { ...outer, ...asRecord(outer.internal_anthropic_catchall) };
}

/** assistant の発言の本文。text ブロックを優先し、無ければ道具の呼び出しを「Bash: 説明」の形にする */
export function assistantLine(ev: Record<string, unknown>): { text?: string; tool?: string } {
  const message = asRecord(inner(ev, "assistant").message);
  const blocks = Array.isArray(message.content) ? message.content.map(asRecord) : [];
  const text = blocks
    .filter((b) => b.type === "text" && typeof b.text === "string" && b.text.trim())
    .map((b) => String(b.text))
    .join("\n");
  if (text) return { text };
  const use = blocks.find((b) => b.type === "tool_use" && typeof b.name === "string");
  if (!use) return {};
  const input = asRecord(use.input);
  const detail = [input.description, input.command, input.file_path, input.pattern].find(
    (v): v is string => typeof v === "string" && v.trim() !== "",
  );
  return { tool: detail ? `${String(use.name)}: ${detail}` : String(use.name) };
}

/** 1つの発言の本文 (古い形の最上位の text も読む)。道具の呼び出しだけの発言は空 */
function eventText(ev: Record<string, unknown>): string {
  const raw = ev.text ?? ev.content ?? ev.message;
  if (typeof raw === "string" && raw.trim()) return raw;
  const result = inner(ev, "result").result;
  if (typeof result === "string" && result.trim()) return result;
  return assistantLine(ev).text ?? "";
}

/**
 * 最後の応答を読むために読む発言の数。ターンの後に system などの発言が続いても result に届く数にする。
 * 種類は result だけに絞る (道具の呼び出しまで返すと道具の結果の上限を超え、読めずに捨てられる)
 */
export const RESPONSE_EVENTS_LIMIT = 100;

/** 読めなかった list_events を、件数を減らして引き直す順 */
export const FALLBACK_EVENTS_LIMITS = [30, 10] as const;

/** list_events の返り値が発言の並びとして読めたか (道具の結果の上限を超えた知らせの文字列などは読めない) */
export function isEventPage(events: unknown): boolean {
  const record = asRecord(events);
  return Array.isArray(events) || Array.isArray(record.data) || Array.isArray(record.events);
}

/** 読めるまで件数を減らして list_events を引く。どの件数でも読めなければ null */
export async function readEventPage(
  read: (limit: number) => Promise<unknown>,
  limits: readonly number[],
): Promise<unknown> {
  for (const limit of limits) {
    const events = await read(limit).catch(() => null);
    if (isEventPage(events)) return events;
  }
  return null;
}

/** list_events の最後の応答だけを読む (9.2 log)。並びは古い順 */
export function lastResponseText(events: unknown): string {
  const list = eventList(events);
  for (let i = list.length - 1; i >= 0; i--) {
    const text = eventText(list[i] ?? {});
    if (text) return text;
  }
  return "";
}

/** いまの作業の1行を探すために読む発言の数。種類は assistant に絞り、道具の結果の大きな本文を返させない */
export const ACTIVITY_EVENTS_LIMIT = 20;

/** いまの作業の1行が読めなかったときに引き直す件数 */
export const ACTIVITY_FALLBACK_LIMITS = [5] as const;

/** 最新の発言の時刻と、いまの作業の1行の元 */
export function latestEventActivity(events: unknown): { at?: string; text?: string } {
  const sorted = eventList(events)
    .map((ev) => ({ ev, at: typeof ev.created_at === "string" ? ev.created_at : "" }))
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  const at = sorted[0]?.at;
  // 道具の呼び出しより、Worker が書いた説明の文のほうが「いま何をしているか」を表す
  let text: string | undefined;
  let tool: string | undefined;
  for (const { ev } of sorted) {
    const body = eventText(ev);
    if (body) {
      text = body;
      break;
    }
    tool ??= assistantLine(ev).tool;
  }
  const body = text ?? tool;
  return { ...(at ? { at } : {}), ...(body ? { text: body } : {}) };
}

const ARTIFACT_URL_RE = /https:\/\/claude\.ai\/artifact\/[A-Za-z0-9_-]+/g;

/** 発言の message.content のブロック (assistant・user 共通) */
function contentBlocks(ev: Record<string, unknown>, kind: string): Record<string, unknown>[] {
  const message = asRecord(inner(ev, kind).message);
  return Array.isArray(message.content) ? message.content.map(asRecord) : [];
}

/** tool_result の中身 (文字列・text ブロックの配列・入れ子) から文字列だけを集める */
function resultStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) resultStrings(item, out);
  } else if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    if (typeof record.text === "string") out.push(record.text);
    if ("content" in record) resultStrings(record.content, out);
  }
  return out;
}

/**
 * Worker が Artifact ツールで公開した URL を、tool_use と tool_result の組から拾う。
 * 本文 (text ブロック) で URL に触れただけの発言や、ほかのツールの結果に出た URL は拾わない。
 * 公開 (action の無い呼び出しと publish) だけが対象で、同じ URL は1つにまとめる
 */
export function publishedArtifacts(events: unknown): PublishedArtifact[] {
  const list = eventList(events);
  const uses = new Map<string, { title?: string }>();
  for (const ev of list) {
    for (const block of contentBlocks(ev, "assistant")) {
      if (block.type !== "tool_use" || block.name !== "Artifact") continue;
      const input = asRecord(block.input);
      if (typeof input.action === "string" && input.action !== "publish") continue;
      if (typeof block.id !== "string" || !block.id) continue;
      uses.set(block.id, {
        ...(typeof input.title === "string" && input.title ? { title: input.title } : {}),
      });
    }
  }
  if (uses.size === 0) return [];
  const out: PublishedArtifact[] = [];
  const seen = new Set<string>();
  for (const ev of list) {
    for (const block of contentBlocks(ev, "user")) {
      if (block.type !== "tool_result" || block.is_error === true) continue;
      const use = typeof block.tool_use_id === "string" ? uses.get(block.tool_use_id) : undefined;
      if (!use) continue;
      for (const text of resultStrings(block.content)) {
        for (const url of text.match(ARTIFACT_URL_RE) ?? []) {
          if (seen.has(url)) {
            // 更新で題が付いたときは、題の無い先の分へ題だけ足す
            const prev = out.find((a) => a.ref === url);
            if (prev && !prev.title && use.title) prev.title = use.title;
            continue;
          }
          seen.add(url);
          out.push({ ref: url, ...(use.title ? { title: use.title } : {}) });
        }
      }
    }
  }
  return out;
}

/**
 * finished の確かめに使う1回の list_events (result・assistant・user) から、
 * 最後の応答の本文と公開した Artifact をまとめて読む。本文は result の発言だけから読む
 * (result の発言が無い古い形では、従来どおり全発言から読む)
 */
export function responseAndArtifacts(events: unknown): {
  text: string;
  published_artifacts: PublishedArtifact[];
} {
  const list = eventList(events);
  const resultOnly = list.filter((ev) => {
    const result = inner(ev, "result").result;
    return typeof result === "string" && result.trim() !== "";
  });
  return {
    text: resultOnly.length > 0 ? lastResponseText(resultOnly) : lastResponseText(list),
    published_artifacts: publishedArtifacts(list),
  };
}

/** get_session の post_turn_summary.status_detail (トップと external_metadata のどちらにも出る) */
function statusDetail(session: Record<string, unknown>): string {
  const meta = asRecord(session.external_metadata);
  const summary = { ...asRecord(meta.post_turn_summary), ...asRecord(session.post_turn_summary) };
  return typeof summary.status_detail === "string" ? summary.status_detail.trim() : "";
}

/** 道具の許可の求めで止まっているか。最後の応答は前のターンのものなので、止まった理由は許可の求めから読む */
export function isWaitingOnPermission(session: Record<string, unknown>): boolean {
  return /waiting on permission/i.test(statusDetail(session));
}

/** 許可の求めを探すために読む発言の数。種類は control_request に絞る */
export const PERMISSION_EVENTS_LIMIT = 20;

/**
 * いちばん新しい道具の許可の求め (can_use_tool) を、Conductor が次の手を決められる1文にする。
 * 安全確認 (rm の変数のパスなど) は bypassPermissions でも出て、無人の Worker では誰も答えない
 */
export function pendingPermissionQuestion(events: unknown): string {
  const list = eventList(events);
  for (let i = list.length - 1; i >= 0; i--) {
    const request = asRecord(inner(list[i] ?? {}, "control_request").request);
    if (request.subtype !== "can_use_tool") continue;
    const tool = [request.display_name, request.tool_name].find(
      (v): v is string => typeof v === "string" && v !== "",
    );
    const reason =
      typeof request.decision_reason === "string" ? request.decision_reason.trim() : "";
    return `${tool ?? "道具"} の許可の求めで止まっています${reason ? `：${reason}` : ""}。誰も答えないので、中断して書き直させてください`;
  }
  return "道具の許可の求めで止まっています。誰も答えないので、中断して書き直させてください";
}

// Claude Code が上限で止めたときの文言だけを拾う。報告の本文の「limit」「上限」とは取り違えない
const USAGE_LIMIT_TEXT_RE =
  /hit your (?:weekly |session |5-hour |daily )?limit|usage limit|使用量の上限に達し/i;

/** 使用量の上限で止まったセッションなら usage_limited と戻る時刻を返す。text は最後の応答 */
export function usageLimitedStatus(session: Record<string, unknown>, text = ""): ExecStatus | null {
  const limit = asRecord(asRecord(session.external_metadata).rate_limit_info);
  if (
    limit.status !== "rejected" &&
    !USAGE_LIMIT_TEXT_RE.test(statusDetail(session)) &&
    !USAGE_LIMIT_TEXT_RE.test(text)
  ) {
    return null;
  }
  const resetsAt =
    typeof limit.resetsAt === "number" ? new Date(limit.resetsAt * 1000).toISOString() : undefined;
  return { state: "usage_limited", ...(resetsAt ? { resets_at: resetsAt } : {}) };
}

/**
 * failed の get_session から止まった理由を読む。週や5時間の上限で止まったセッションも failed の箱に入るため、
 * 上限なら usage_limited と戻る時刻を返し、Conductor が会話記録を読みに行かずに済むようにする
 */
export function failedSessionStatus(session: Record<string, unknown>): ExecStatus {
  const limited = usageLimitedStatus(session);
  if (limited) return limited;
  const detail = statusDetail(session);
  const reason = session.status_reason ?? session.error ?? (detail || "session failed");
  return { state: "failed", reason: String(reason) };
}

/** エージェントに届かないときの文面。Worker のセッションは消えているので催促せず、Conductor に付け直しを促す */
export function unreachableMessage(agentId: string): string {
  return `エージェント ${agentId} に届かず Worker が消えました。マシン・WSL の起動を確かめ、作業フォルダの変更を引き継いで付け直してください。Worker には催促していません`;
}

/**
 * セッションのエージェントに届かないか。computer_unreachable はエージェントが落ちたしるし。
 * disconnected は常駐 (remote-control) を持つエージェントでだけ見る (クラウドは作業を終えたセッションも disconnected になる)
 */
export function isSessionUnreachable(
  session: Record<string, unknown>,
  options: { disconnected: boolean },
): boolean {
  const meta = asRecord(session.external_metadata);
  const initError = { ...asRecord(meta.last_init_error), ...asRecord(session.last_init_error) };
  if (initError.error_kind === "computer_unreachable") return true;
  const connection = session.connection_status ?? meta.connection_status;
  return options.disconnected && connection === "disconnected";
}

export async function workingSessionStatus(
  list: (kinds: string[], limit: number) => Promise<unknown>,
): Promise<ExecStatus> {
  // FIX-68: セッションの updated_at は作業中でもほとんど変わらないので、最新の発言の時刻を「最後の動き」にする
  // あわせて最新の発言の本文を note (いまの作業の1行の元) として返す
  const read = (kinds: string[]) => (limit: number) => list(kinds, limit);
  // 画像などの大きな道具の結果が user に入ると上限を超えて読めないので、最後は assistant だけで引く
  const rawEvents =
    (await readEventPage(read(["assistant", "user"]), [
      ACTIVITY_EVENTS_LIMIT,
      ...ACTIVITY_FALLBACK_LIMITS,
    ])) ?? (await readEventPage(read(["assistant"]), [ACTIVITY_EVENTS_LIMIT]));
  const latest = latestEventActivity(rawEvents);
  const artifacts = publishedArtifacts(rawEvents);
  return {
    state: "working",
    ...(latest.at ? { last_activity_at: latest.at } : {}),
    ...(latest.text ? { note: latest.text } : {}),
    ...(artifacts.length > 0 ? { published_artifacts: artifacts } : {}),
  };
}

/** Claude Remote Controlが返すセッション状態を接頭辞なしの小文字にそろえる。 */
export function normalizeBucket(raw: unknown): string {
  return String(raw ?? "")
    .trim()
    .replace(/^SESSION_STATUS_BUCKET_/i, "")
    .toLowerCase();
}
