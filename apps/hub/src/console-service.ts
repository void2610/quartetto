import {
  conductorStateUpdateSchema,
  consoleChatMessageCreateSchema,
  consoleMessageCreateSchema,
  consoleReplyCreateSchema,
  generateId,
  relayHostOf,
} from "@quartetto/core";
import { agentFitHostIds, providerKeyLabel } from "@quartetto/core/pure/agents-hosts";
// Console の RPC の本体 (15節, CN-03, CN-05, CN-06)。
// ConsoleApi (WorkerEntrypoint) はこれへの薄いラッパーで、テストはこの関数群を直接使う。
// 読み取りは既存の Hub のクエリと同じ形を返し、書き込みは console_messages への追加だけ。
import {
  ARTIFACTS_PAGE_SIZE,
  ARTIFACT_GROUPS,
  ARTIFACT_GROUP_KINDS,
  type ArtifactGroup,
  HUMAN_ARTIFACT_KINDS,
  LEASE_CARD_ARTIFACTS,
  artifactGroupOf,
  artifactOwnTitle,
  isArtifactGroup,
} from "@quartetto/core/pure/artifact-view";
import {
  type ConductorState,
  type ConductorStateUpdate,
  type ConductorWakeStats,
  type ConsoleChatMessageCreate,
  type ConsoleConversationCursor,
  type ConsoleConversationItem,
  type ConsoleConversationPage,
  type ConsoleReply,
  type ConsoleReplyCreate,
  buildConversation,
  isAskAboutText,
  jstDayStart,
} from "@quartetto/core/pure/console";
import type {
  ConsoleAgendaItem,
  ConsoleAgendaListItem,
  ConsoleAgendaListPage,
  ConsoleAgendaListQuery,
  ConsoleAgentDetail,
  ConsoleAgentItem,
  ConsoleApiShape,
  ConsoleArtifactBrief,
  ConsoleArtifactItem,
  ConsoleArtifactListItem,
  ConsoleArtifactPage,
  ConsoleArtifactQuery,
  ConsoleAttachmentData,
  ConsoleAttachmentMeta,
  ConsoleEventItem,
  ConsoleExecutorDetail,
  ConsoleExecutorItem,
  ConsoleFinishedTasksPage,
  ConsoleHostDetail,
  ConsoleHostItem,
  ConsoleLeaseItem,
  ConsoleMemoryCreate,
  ConsoleMemoryData,
  ConsoleMemoryItem,
  ConsoleMemoryReviewAnswer,
  ConsoleMemoryReviewItem,
  ConsoleMemoryWaitingItem,
  ConsoleMessage,
  ConsoleMessageCreate,
  ConsolePoolItem,
  ConsolePrItem,
  ConsoleProjectItem,
  ConsoleProviderItem,
  ConsoleResourceEventItem,
  ConsoleSnapshot,
  ConsoleTaskDetail,
  ConsoleTaskItem,
} from "@quartetto/core/pure/console";
import {
  AGENDA_LIST_PAGE_SIZE,
  FINISHED_TASKS_PAGE_SIZE,
  shownWorkerState,
} from "@quartetto/core/pure/console";
import { isHumanDoneText } from "@quartetto/core/pure/deliverable";
import type { SummaryResponse } from "@quartetto/core/pure/summary";
import type { PoolUsage } from "@quartetto/core/pure/usage";
import {
  attachmentMetasFor,
  decodeAttachments,
  getConsoleAttachment,
  insertAttachments,
} from "./attachments.js";
import { UNFINISHED_TASK_STATUS, addEvent, now, parseJson, stringifyJson } from "./db/helpers.js";
import { runDreamingOnDemand } from "./dreaming.js";
import type { Env } from "./env.js";
import { addMemoryInstruction, answerMemoryReview } from "./routes/memory-reviews.js";
import { createMemory, patchMemory } from "./routes/records.js";
export {
  attachmentMetasFor,
  base64ToBytes,
  bytesToBase64,
  decodeAttachments,
  getConsoleAttachment,
  insertAttachments,
} from "./attachments.js";
import { ApiError, notFound } from "./errors.js";
import { readRelayAgentConnected } from "./relay-status.js";
import { agendaOut } from "./routes/records.js";
import { buildSummary } from "./routes/system.js";
import { getTask } from "./routes/tasks.js";
import { humanActionTaskData, registerHumanDoneArtifact, syncHumanWait } from "./task-state.js";
import { writeTask } from "./task-write.js";
import { writeWaiting } from "./waiting-write.js";

interface AgendaRowFull {
  id: string;
  kind: string;
  content: string;
  ref: string | null;
  due_at: string | null;
  status: string;
  options: string;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
}

interface ConsoleMessageRow {
  id: string;
  action: string;
  ref: string | null;
  text: string | null;
  created_at: string;
  picked_at: string | null;
  delivered_at?: string | null;
  delivery_failed_at?: string | null;
  source?: string | null;
}

interface ConsoleReplyRow {
  id: string;
  text: string;
  in_reply_to: string | null;
  turn_id: string | null;
  created_at: string;
  /** CN-25: turn.complete で確定した時刻。追記は確定まで */
  finalized_at?: string | null;
}

interface ConductorStateRow {
  id: string;
  state: string;
  session_id: string | null;
  turn_started_at: string | null;
  turn_completed_at: string | null;
  heartbeat_at: string | null;
  updated_at: string;
  usage_limit_until?: string | null;
  stopped_by_human_at?: string | null;
}

export const consoleMessageOut = (
  r: ConsoleMessageRow,
  attachments: ConsoleAttachmentMeta[] = [],
): ConsoleMessage => ({
  id: r.id,
  action: r.action as ConsoleMessage["action"],
  ref: r.ref,
  text: r.text,
  created_at: r.created_at,
  picked_at: r.picked_at,
  delivered_at: r.delivered_at ?? null,
  delivery_failed_at: r.delivery_failed_at ?? null,
  source: r.source === "chat" ? "chat" : "console",
  attachments,
});

export const consoleReplyOut = (
  r: ConsoleReplyRow,
  attachments: ConsoleAttachmentMeta[] = [],
): ConsoleReply => ({
  id: r.id,
  text: r.text,
  in_reply_to: r.in_reply_to,
  turn_id: r.turn_id,
  created_at: r.created_at,
  attachments,
});

export const conductorStateOut = (r: ConductorStateRow): ConductorState => ({
  id: "conductor",
  state: r.state as ConductorState["state"],
  session_id: r.session_id,
  turn_started_at: r.turn_started_at,
  turn_completed_at: r.turn_completed_at,
  heartbeat_at: r.heartbeat_at,
  updated_at: r.updated_at,
  usage_limit_until: r.usage_limit_until ?? null,
  stopped_by_human_at: r.stopped_by_human_at ?? null,
});

/** CN-14 の会話。messages と replies の直近を時刻順 (古い順) に混ぜる */
export async function getConversation(
  db: D1Database,
  limit = 50,
): Promise<ConsoleConversationItem[]> {
  const { results: messages } = await db
    .prepare("SELECT * FROM console_messages ORDER BY created_at DESC, id DESC LIMIT ?")
    .bind(limit)
    .all<ConsoleMessageRow>();
  const { results: replies } = await db
    .prepare("SELECT * FROM console_replies ORDER BY created_at DESC, id DESC LIMIT ?")
    .bind(limit)
    .all<ConsoleReplyRow>();
  const metas = await attachmentMetasFor(db, [
    ...messages.map((m) => m.id),
    ...replies.map((r) => r.id),
  ]);
  return buildConversation(
    messages.map((m) => consoleMessageOut(m, metas.get(m.id) ?? [])),
    replies.map((r) => consoleReplyOut(r, metas.get(r.id) ?? [])),
    limit,
  );
}

/** 古い会話の1ページの上限 */
const CONVERSATION_BEFORE_MAX = 100;

/** 会話の before より古い発言を limit 件、古い順に返す。before と limit は指定必須 */
export async function getConversationBefore(
  db: D1Database,
  before: ConsoleConversationCursor,
  limit: number,
): Promise<ConsoleConversationPage> {
  if (
    typeof before?.created_at !== "string" ||
    before.created_at === "" ||
    typeof before.id !== "string" ||
    before.id === ""
  ) {
    throw new ApiError("validation_failed", "before には created_at と id が要る", { before });
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > CONVERSATION_BEFORE_MAX) {
    throw new ApiError(
      "validation_failed",
      `limit は 1〜${CONVERSATION_BEFORE_MAX} の整数でなければならない`,
      { limit },
    );
  }
  // created_at <= ? を索引の範囲に使い、同じ created_at の中は id で切る
  const page = (table: string) =>
    db
      .prepare(
        `SELECT * FROM ${table} WHERE created_at <= ?1 AND (created_at < ?1 OR id < ?2) ORDER BY created_at DESC, id DESC LIMIT ?3`,
      )
      .bind(before.created_at, before.id, limit + 1);
  const { results: messages } = await page("console_messages").all<ConsoleMessageRow>();
  const { results: replies } = await page("console_replies").all<ConsoleReplyRow>();
  const merged = buildConversation(
    messages.map((m) => consoleMessageOut(m)),
    replies.map((r) => consoleReplyOut(r)),
    0,
  );
  const items = merged.slice(-limit);
  const metas = await attachmentMetasFor(
    db,
    items.map((i) => i.id),
  );
  return {
    items: items.map((i) => ({ ...i, attachments: metas.get(i.id) ?? [] })),
    has_more: merged.length > limit,
  };
}

export async function getConductorState(db: D1Database): Promise<ConductorState | null> {
  const row = await db
    .prepare("SELECT * FROM conductor_state WHERE id = 'conductor'")
    .first<ConductorStateRow>();
  return row ? conductorStateOut(row) : null;
}

/** CN-13: Conductor の返事を1件足す */
/** CN-25: 返事の入力。finalized が true なら作った (追記した) 時点で確定する */
export type ConsoleReplyCreateInput = ConsoleReplyCreate & { finalized?: boolean };

/**
 * CN-13 / CN-25: Conductor の返事を足す。turn_id が同じ未確定の返事があれば、
 * 新しい行は作らずその返事に追記する (turn.step のたびに呼ばれる)。
 * 確定済みの返事への追記は already_exists (409)。
 */
export async function addConsoleReply(
  db: D1Database,
  input: ConsoleReplyCreateInput,
): Promise<ConsoleReply> {
  const finalizeNow = input.finalized === true;
  const parsed = consoleReplyCreateSchema.parse(input);
  const decoded = decodeAttachments(parsed.attachments);
  const ts = now();
  if (parsed.turn_id) {
    const existing = await db
      .prepare("SELECT * FROM console_replies WHERE turn_id = ?")
      .bind(parsed.turn_id)
      .first<ConsoleReplyRow>();
    if (existing) {
      if (existing.finalized_at) {
        throw new ApiError("already_exists", "console reply is already finalized", {
          turn_id: parsed.turn_id,
        });
      }
      const text = existing.text ? `${existing.text}\n\n${parsed.text}` : parsed.text;
      await db
        .prepare("UPDATE console_replies SET text = ?, finalized_at = ? WHERE id = ?")
        .bind(text, finalizeNow ? ts : null, existing.id)
        .run();
      const added = await insertAttachments(db, "reply", existing.id, decoded, ts);
      const metas = await attachmentMetasFor(db, [existing.id]);
      const updated = await db
        .prepare("SELECT * FROM console_replies WHERE id = ?")
        .bind(existing.id)
        .first<ConsoleReplyRow>();
      return consoleReplyOut(updated as ConsoleReplyRow, metas.get(existing.id) ?? added);
    }
  }
  const id = generateId("reply");
  await db
    .prepare(
      "INSERT INTO console_replies (id, text, in_reply_to, turn_id, created_at, finalized_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(
      id,
      parsed.text,
      parsed.in_reply_to ?? null,
      parsed.turn_id ?? null,
      ts,
      finalizeNow ? ts : null,
    )
    .run();
  const metas = await insertAttachments(db, "reply", id, decoded, ts);
  const row = await db
    .prepare("SELECT * FROM console_replies WHERE id = ?")
    .bind(id)
    .first<ConsoleReplyRow>();
  return consoleReplyOut(row as ConsoleReplyRow, metas);
}

/** CN-25: turn.complete で返事を確定する。その turn の返事があれば true */
export async function finalizeConsoleReply(
  db: D1Database,
  turnId: string,
): Promise<{ finalized: boolean }> {
  const existing = await db
    .prepare("SELECT * FROM console_replies WHERE turn_id = ?")
    .bind(turnId)
    .first<ConsoleReplyRow>();
  if (!existing) return { finalized: false };
  if (!existing.finalized_at) {
    await db
      .prepare("UPDATE console_replies SET finalized_at = ? WHERE id = ?")
      .bind(now(), existing.id)
      .run();
  }
  return { finalized: true };
}

/** CN-16: chat からの発言を source: "chat" で足す。picked_at は created_at と同じ時刻 */
export async function addConsoleChatMessage(
  db: D1Database,
  input: ConsoleChatMessageCreate,
): Promise<ConsoleMessage> {
  const parsed = consoleChatMessageCreateSchema.parse(input);
  const id = generateId("console");
  const ts = now();
  await db
    .prepare(
      "INSERT INTO console_messages (id, action, ref, text, created_at, picked_at, delivered_at, source) VALUES (?, ?, ?, ?, ?, ?, ?, 'chat')",
    )
    .bind(id, parsed.action ?? "note", parsed.ref ?? null, parsed.text, ts, ts, ts)
    .run();
  const row = await db
    .prepare("SELECT * FROM console_messages WHERE id = ?")
    .bind(id)
    .first<ConsoleMessageRow>();
  return consoleMessageOut(row as ConsoleMessageRow);
}

/** waiting_on が human のタスクを conductor 待ちにし、済んだ human_action を消す。タスクでなければ何もしない */
async function passBallToConductor(db: D1Database, ref: string, ts: string): Promise<void> {
  const task = await db
    .prepare("SELECT data FROM tasks WHERE id = ?")
    .bind(ref)
    .first<{ data: string }>();
  if (!task) return;
  const data = parseJson<Record<string, unknown>>(task.data, {});
  if (data.waiting_on !== "human") return;
  const { human_action: _done, ...rest } = data;
  // 知らせは呼び出し側 (postMessage) の notifyInbox が最後に1回出すので、ここでは inbox を渡さない
  await writeTask({ DB: db }, async (writeRow) => {
    await writeRow({
      kind: "data",
      id: ref,
      data: stringifyJson({ ...rest, waiting_on: "conductor" }),
      updatedAt: ts,
    });
    await syncHumanWait({ DB: db }, ref, writeRow);
  });
}

/** CN-15: Conductor の様子を上書きする (1行だけ) */
export async function putConductorState(
  db: D1Database,
  input: ConductorStateUpdate,
): Promise<ConductorState> {
  const parsed = conductorStateUpdateSchema.parse(input);
  const ts = now();
  // usage_limit_until を省いた更新は今の値を保つ (turn の開始・完了の更新で上限表示を消さない)
  const usageLimitUntil =
    parsed.usage_limit_until !== undefined
      ? parsed.usage_limit_until
      : ((await getConductorState(db))?.usage_limit_until ?? null);
  await db
    .prepare(
      `INSERT INTO conductor_state (id, state, session_id, turn_started_at, turn_completed_at, heartbeat_at, updated_at, usage_limit_until)
       VALUES ('conductor', ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET state = excluded.state, session_id = excluded.session_id,
         turn_started_at = excluded.turn_started_at, turn_completed_at = excluded.turn_completed_at,
         heartbeat_at = excluded.heartbeat_at, updated_at = excluded.updated_at,
         usage_limit_until = excluded.usage_limit_until`,
    )
    .bind(
      parsed.state,
      parsed.session_id ?? null,
      parsed.turn_started_at ?? null,
      parsed.turn_completed_at ?? null,
      parsed.heartbeat_at ?? null,
      ts,
      usageLimitUntil,
    )
    .run();
  const current = (await getConductorState(db)) as ConductorState;
  // 終了の後に Conductor が動き出した (人間が手で起こした等) なら、終了中の印を外す
  const stoppedAt = current.stopped_by_human_at
    ? Date.parse(current.stopped_by_human_at)
    : Number.NaN;
  const beat = current.heartbeat_at ? Date.parse(current.heartbeat_at) : Number.NaN;
  if (Number.isFinite(stoppedAt) && Number.isFinite(beat) && beat - stoppedAt > STOP_SETTLE_MS) {
    await db
      .prepare("UPDATE conductor_state SET stopped_by_human_at = NULL WHERE id = 'conductor'")
      .run();
    return { ...current, stopped_by_human_at: null };
  }
  return current;
}

/** 終了を頼んでから本体が下りるまでに届く heartbeat を、動き出しと取り違えない間 */
const STOP_SETTLE_MS = 2 * 60_000;

/** 中継エージェントの接続の有無 (CN-23)。RelayHub には聞かず D1 の relay_agent_status を読む */
/** 起動・終了ボタンの頼み。中継の口が無い環境では渡さない */
export type ConductorPowerFn = ConsoleApiShape["conductorPower"];

interface TaskRow {
  id: string;
  project_id: string | null;
  parent_id: string | null;
  title: string;
  status: string;
  notes: string;
  data: string;
  created_at: string;
  updated_at: string;
}
interface LeaseRow {
  id: string;
  executor_id: string;
  agent_id?: string | null;
  host_id?: string | null;
  project_id: string;
  task_id: string | null;
  status: string;
  external_ref: string;
  acquired_at: string;
  updated_at: string;
  activity_text?: string | null;
  last_activity_at?: string | null;
}
interface EventRow {
  seq: number;
  task_id: string | null;
  lease_id: string | null;
  type: string;
  payload: string;
  created_at: string;
}

const taskOut = (r: TaskRow): ConsoleTaskItem => ({ ...r, data: parseJson(r.data, {}) });

/** 人間向けの成果物の kind (定数なので SQL に直に書く) */
const HUMAN_KINDS_SQL = HUMAN_ARTIFACT_KINDS.map((k) => `'${k}'`).join(", ");

// data は PR の本文などで大きいので、題に使う title と message だけを取り出す
const ARTIFACT_BRIEF_COLUMNS = `a.id, a.task_id, a.lease_id, a.kind, a.ref, a.state, a.created_at,
  CASE WHEN json_valid(a.data) THEN json_extract(a.data, '$.title') END AS data_title,
  CASE WHEN json_valid(a.data) THEN json_extract(a.data, '$.message') END AS data_message`;

interface ArtifactBriefRow {
  id: string;
  task_id: string | null;
  lease_id: string | null;
  kind: string;
  ref: string;
  state: string | null;
  created_at: string;
  data_title: unknown;
  data_message: unknown;
}

const artifactBriefOut = (r: ArtifactBriefRow): ConsoleArtifactBrief => ({
  id: r.id,
  task_id: r.task_id,
  lease_id: r.lease_id,
  kind: r.kind,
  ref: r.ref,
  state: r.state,
  title: artifactOwnTitle({ title: r.data_title, message: r.data_message }),
  created_at: r.created_at,
});

/** D1 は1つの文に100個までしか値を結べないため、IN (...) はこの件数ずつに分ける */
const IN_CHUNK = 90;
const eventOut = (r: EventRow): ConsoleEventItem => ({
  ...r,
  payload: parseJson(r.payload, {}),
});

export function createConsoleService(
  db: D1Database,
  notifyInbox?: () => Promise<void>,
  waitInbox?: (timeoutMs: number) => Promise<boolean>,
  conductorPower: ConductorPowerFn = async () => ({
    ok: false,
    error: "中継の口 (RELAY_HUB) がありません",
  }),
  // 録画は D1 ではなく MediaStore にあるので、ConsoleApi が直に引く
): Omit<ConsoleApiShape, "media"> {
  // タスクの行の書き込みは writeTask を通す。知らせは各操作の最後の notifyInbox が1回出すので inbox は渡さない
  const taskEnv = { DB: db };
  const summary = (): Promise<SummaryResponse> => buildSummary(db);

  const agenda = async (): Promise<ConsoleAgendaItem[]> => {
    const { results } = await db
      .prepare("SELECT * FROM agenda WHERE status = 'open' ORDER BY due_at, created_at")
      .all<AgendaRowFull>();
    const metas = await attachmentMetasFor(
      db,
      results.map((r) => r.id),
    );
    return results.map((r) => ({
      ...(agendaOut(r) as ConsoleAgendaItem),
      attachments: metas.get(r.id) ?? [],
    }));
  };

  // FIX-59: 今回の判断の束で決めたもの。open の question_to_human の最古の
  // created_at 以降に resolved_at がある done の question_to_human を、resolved_at 順に返す。
  // open が無ければ束は無いので空
  const decidedAgenda = async (): Promise<ConsoleAgendaItem[]> => {
    const oldest = await db
      .prepare(
        "SELECT MIN(created_at) AS min_created FROM agenda WHERE status = 'open' AND kind = 'question_to_human'",
      )
      .first<{ min_created: string | null }>();
    if (!oldest?.min_created) return [];
    const { results } = await db
      .prepare(
        "SELECT * FROM agenda WHERE kind = 'question_to_human' AND status = 'done' AND resolved_at IS NOT NULL AND resolved_at >= ? ORDER BY resolved_at ASC, created_at ASC",
      )
      .bind(oldest.min_created)
      .all<AgendaRowFull>();
    const metas = await attachmentMetasFor(
      db,
      results.map((r) => r.id),
    );
    return results.map((r) => ({
      ...(agendaOut(r) as ConsoleAgendaItem),
      attachments: metas.get(r.id) ?? [],
    }));
  };

  // 控えの画面 (Agenda.dc.html): 判断のカード以外の控えを状態ごとに30件ずつ返す。
  // open は「期限が過ぎた (due_at の古い順) → 期限つき (due_at の近い順) →
  // 期限なし (created_at の新しい順)」。区切りごとに agenda_open_list の索引の順で
  // 31件まで読み、並べ直さずに頭から取るので、読む行は区切りごとの31件までに収まる
  // (期限の区切りでは、間に挟まる判断のカードの行も読む)。done は直近7日を
  // resolved_at の新しい順で、agenda_kind_status_resolved で引く。
  // 続きは OFFSET でなく並びのキー (cursor) で引く。cursor には基準の時刻
  // (open の as_of / done の since) も入れ、ページの途中で区切りや窓が動かないようにする
  type AgendaListRow = Omit<AgendaRowFull, "options">;
  type AgendaListCursor =
    | {
        v: 1;
        status: "open";
        as_of: string;
        group: 0 | 1 | 2;
        due_at: string | null;
        created_at: string;
        kind: string;
        id: string;
      }
    | { v: 1; status: "done"; since: string; resolved_at: string; id: string };
  const AGENDA_LIST_KINDS_SQL = "('followup', 'rule_candidate', 'waiting_on')";
  const AGENDA_LIST_COLUMNS =
    "id, kind, content, ref, due_at, status, created_at, updated_at, resolved_at";
  const encodeAgendaCursor = (cursor: AgendaListCursor): string =>
    btoa(JSON.stringify(cursor)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const decodeAgendaCursor = (
    raw: string | null | undefined,
    status: "open" | "done",
  ): AgendaListCursor | null => {
    if (!raw) return null;
    let parsed: unknown;
    try {
      const b64 = raw.replace(/-/g, "+").replace(/_/g, "/");
      parsed = JSON.parse(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "=")));
    } catch {
      throw new Error("cursor が不正です");
    }
    const c = parsed as Record<string, unknown>;
    const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;
    if (c.v !== 1 || c.status !== status) throw new Error("cursor が不正です");
    if (status === "open") {
      if (
        !str(c.as_of) ||
        (c.group !== 0 && c.group !== 1 && c.group !== 2) ||
        !(c.due_at === null || str(c.due_at)) ||
        !str(c.created_at) ||
        !str(c.kind) ||
        !str(c.id)
      ) {
        throw new Error("cursor が不正です");
      }
    } else if (!str(c.since) || !str(c.resolved_at) || !str(c.id)) {
      throw new Error("cursor が不正です");
    }
    return parsed as AgendaListCursor;
  };

  // 1ページ分の ref を種類ごとにまとめて IN で1回ずつ引く (行ごとに問い合わせない)
  const agendaListItems = async (rows: AgendaListRow[]): Promise<ConsoleAgendaListItem[]> => {
    const refsOf = (prefix: string) => [
      ...new Set(rows.flatMap((r) => (r.ref?.startsWith(prefix) ? [r.ref] : []))),
    ];
    const taskRefs = refsOf("tsk_");
    const consoleRefs = refsOf("con_");
    const utteranceRefs = refsOf("utt_");
    const marks = (refs: string[]) => refs.map(() => "?").join(", ");
    const [taskRows, consoleRows, utteranceRows] = await Promise.all([
      taskRefs.length > 0
        ? db
            .prepare(`SELECT id, title FROM tasks WHERE id IN (${marks(taskRefs)})`)
            .bind(...taskRefs)
            .all<{ id: string; title: string }>()
            .then((r) => r.results)
        : Promise.resolve([] as { id: string; title: string }[]),
      consoleRefs.length > 0
        ? db
            .prepare(`SELECT id, text FROM console_messages WHERE id IN (${marks(consoleRefs)})`)
            .bind(...consoleRefs)
            .all<{ id: string; text: string | null }>()
            .then((r) => r.results)
        : Promise.resolve([] as { id: string; text: string | null }[]),
      utteranceRefs.length > 0
        ? db
            .prepare(
              `SELECT id, text, console_message_id FROM utterances WHERE id IN (${marks(utteranceRefs)})`,
            )
            .bind(...utteranceRefs)
            .all<{ id: string; text: string; console_message_id: string | null }>()
            .then((r) => r.results)
        : Promise.resolve([] as { id: string; text: string; console_message_id: string | null }[]),
    ]);
    const taskTitle = new Map(taskRows.map((r) => [r.id, r.title]));
    const consoleText = new Map(consoleRows.map((r) => [r.id, r.text]));
    const utterance = new Map(utteranceRows.map((r) => [r.id, r]));
    return rows.map((r) => {
      const ref = r.ref;
      const utt = ref ? utterance.get(ref) : undefined;
      return {
        ...r,
        ref_title: ref ? (taskTitle.get(ref) ?? null) : null,
        // rule_candidate の本文には要約が付くので、本文を切り分けず ref の発言の原文を返す
        ref_text: ref ? (consoleText.get(ref) ?? utt?.text ?? null) : null,
        ref_message_id: ref
          ? consoleText.has(ref)
            ? ref
            : (utt?.console_message_id ?? null)
          : null,
      };
    });
  };

  const agendaList = async (query: ConsoleAgendaListQuery): Promise<ConsoleAgendaListPage> => {
    const status = query?.status;
    if (status !== "open" && status !== "done") {
      throw new Error("status は open か done です");
    }
    const cursor = decodeAgendaCursor(query.cursor, status);
    const limit = AGENDA_LIST_PAGE_SIZE + 1;
    let rows: AgendaListRow[];
    let nextCursor: AgendaListCursor | null = null;
    if (status === "open") {
      const openCursor = cursor?.status === "open" ? cursor : null;
      const asOf = openCursor?.as_of ?? now();
      const groupOf = (r: AgendaListRow): 0 | 1 | 2 =>
        r.due_at === null ? 2 : r.due_at < asOf ? 0 : 1;
      const groupQuery = (group: 0 | 1 | 2) => {
        const conditions = [
          "status = 'open'",
          `kind IN ${AGENDA_LIST_KINDS_SQL}`,
          group === 0
            ? "due_at IS NOT NULL AND due_at < ?"
            : group === 1
              ? "due_at IS NOT NULL AND due_at >= ?"
              : "due_at IS NULL",
        ];
        const binds: unknown[] = group === 2 ? [] : [asOf];
        if (openCursor && openCursor.group === group) {
          if (group === 2) {
            conditions.push("(created_at, kind, id) < (?, ?, ?)");
            binds.push(openCursor.created_at, openCursor.kind, openCursor.id);
          } else {
            conditions.push("(due_at, created_at, kind, id) > (?, ?, ?, ?)");
            binds.push(openCursor.due_at, openCursor.created_at, openCursor.kind, openCursor.id);
          }
        }
        const order =
          group === 2
            ? "created_at DESC, kind DESC, id DESC"
            : "due_at ASC, created_at ASC, kind ASC, id ASC";
        return db
          .prepare(
            `SELECT ${AGENDA_LIST_COLUMNS} FROM agenda WHERE ${conditions.join(" AND ")} ORDER BY ${order} LIMIT ?`,
          )
          .bind(...binds, limit)
          .all<AgendaListRow>()
          .then((r) => r.results);
      };
      const fromGroup = openCursor?.group ?? 0;
      const groups = await Promise.all(
        ([0, 1, 2] as const).filter((g) => g >= fromGroup).map(groupQuery),
      );
      rows = groups.flat().slice(0, limit);
      const last = rows[AGENDA_LIST_PAGE_SIZE - 1];
      if (rows.length > AGENDA_LIST_PAGE_SIZE && last) {
        nextCursor = {
          v: 1,
          status: "open",
          as_of: asOf,
          group: groupOf(last),
          due_at: last.due_at,
          created_at: last.created_at,
          kind: last.kind,
          id: last.id,
        };
      }
    } else {
      const doneCursor = cursor?.status === "done" ? cursor : null;
      const since = doneCursor?.since ?? new Date(Date.now() - 7 * 24 * 60 * 60_000).toISOString();
      const conditions = [
        "status = 'done'",
        `kind IN ${AGENDA_LIST_KINDS_SQL}`,
        "resolved_at IS NOT NULL AND resolved_at >= ?",
      ];
      const binds: unknown[] = [since];
      if (doneCursor) {
        conditions.push("(resolved_at, id) < (?, ?)");
        binds.push(doneCursor.resolved_at, doneCursor.id);
      }
      const { results } = await db
        .prepare(
          `SELECT ${AGENDA_LIST_COLUMNS} FROM agenda WHERE ${conditions.join(" AND ")} ORDER BY resolved_at DESC, id DESC LIMIT ?`,
        )
        .bind(...binds, limit)
        .all<AgendaListRow>();
      rows = results;
      const last = rows[AGENDA_LIST_PAGE_SIZE - 1];
      if (rows.length > AGENDA_LIST_PAGE_SIZE && last?.resolved_at) {
        nextCursor = {
          v: 1,
          status: "done",
          since,
          resolved_at: last.resolved_at,
          id: last.id,
        };
      }
    }
    return {
      items: await agendaListItems(rows.slice(0, AGENDA_LIST_PAGE_SIZE)),
      next_cursor: nextCursor ? encodeAgendaCursor(nextCursor) : null,
    };
  };

  // 左の一覧の「控え」の件数。kind ごとの索引 (agenda_kind_status_resolved) で数える
  const agendaOpenCount = async (): Promise<number> => {
    const row = await db
      .prepare(
        `SELECT COUNT(*) AS n FROM agenda WHERE kind IN ${AGENDA_LIST_KINDS_SQL} AND status = 'open'`,
      )
      .first<{ n: number }>();
    return row?.n ?? 0;
  };

  const tasks = async (): Promise<ConsoleTaskItem[]> => {
    // FIX-61 (16): active な lease のタスクは状態にかかわらず入れる。
    // 完了したタスクが lease の行で題名ではなく id で出てしまうのを防ぐ
    const { results } = await db
      .prepare(
        `SELECT * FROM tasks WHERE ${UNFINISHED_TASK_STATUS} OR id IN (SELECT task_id FROM leases WHERE status = 'active' AND task_id IS NOT NULL) ORDER BY +updated_at DESC`,
      )
      .all<TaskRow>();
    return results.map(taskOut);
  };

  // 終わったタスク: snapshot には入れず、プロジェクト画面が開いたときにだけ引く。
  // done / cancelled を updated_at の新しい順に、limit / offset で1ページずつ返す。
  // limit = 0 は件数 (total) だけが要るときで、行は返さない (見出しの先読み用)
  const finishedTasks = async (
    projectId: string | null,
    limit = FINISHED_TASKS_PAGE_SIZE,
    offset = 0,
  ): Promise<ConsoleFinishedTasksPage> => {
    const pageSize = Number.isFinite(limit)
      ? Math.max(0, Math.min(Math.floor(limit), 100))
      : FINISHED_TASKS_PAGE_SIZE;
    const pageOffset = Math.max(0, Math.floor(offset) || 0);
    const where =
      projectId === null
        ? "project_id IS NULL AND status IN ('done', 'cancelled')"
        : "project_id = ? AND status IN ('done', 'cancelled')";
    const binds = projectId === null ? [] : [projectId];
    const [countRow, { results }] = await Promise.all([
      db
        .prepare(`SELECT COUNT(*) AS n FROM tasks WHERE ${where}`)
        .bind(...binds)
        .first<{ n: number }>(),
      db
        .prepare(
          `SELECT * FROM tasks WHERE ${where} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`,
        )
        .bind(...binds, pageSize, pageOffset)
        .all<TaskRow>(),
    ]);
    return {
      tasks: results.map(taskOut),
      total: countRow?.n ?? 0,
      limit: pageSize,
      offset: pageOffset,
    };
  };

  // 検索のパレット用: GET /v1/tasks?q= と同じく題名の部分一致で探す (全状態が対象)
  const searchTasks = async (q: string): Promise<ConsoleTaskItem[]> => {
    const query = q.trim();
    if (!query) return [];
    const { results } = await db
      .prepare("SELECT * FROM tasks WHERE title LIKE ? ORDER BY updated_at DESC LIMIT 20")
      .bind(`%${query}%`)
      .all<TaskRow>();
    return results.map(taskOut);
  };

  type LeaseEvent = { payload: string; created_at: string };

  const leaseOutWith = (r: LeaseRow, ev: LeaseEvent | undefined): ConsoleLeaseItem => {
    const payload = ev ? parseJson<Record<string, unknown>>(ev.payload, {}) : {};
    return {
      id: r.id,
      executor_id: r.executor_id,
      agent_id: r.agent_id ?? null,
      host_id: r.host_id ?? null,
      project_id: r.project_id,
      task_id: r.task_id,
      status: r.status,
      external_ref: parseJson(r.external_ref, {}),
      acquired_at: r.acquired_at,
      updated_at: r.updated_at,
      latest_worker_status:
        typeof payload.state === "string"
          ? shownWorkerState(
              payload.state,
              typeof payload.report_status === "string" ? payload.report_status : null,
            )
          : null,
      latest_worker_status_at: ev?.created_at ?? null,
      activity_text: r.activity_text ?? null,
      last_activity_at: r.last_activity_at ?? null,
    };
  };

  // N+1 と D1 の値の数の上限を避けて id を JSON の1値で渡し、lease ごとに MAX(seq) の1行だけを索引で読む
  const latestStatusByLease = async (ids: string[]): Promise<Map<string, LeaseEvent>> => {
    const map = new Map<string, LeaseEvent>();
    if (ids.length === 0) return map;
    const { results } = await db
      .prepare(
        `SELECT lease_id, payload, created_at FROM events WHERE seq IN (
           SELECT (SELECT MAX(seq) FROM events WHERE lease_id = l.value AND type = 'worker.status')
           FROM json_each(?) l)`,
      )
      .bind(JSON.stringify(ids))
      .all<{ lease_id: string; payload: string; created_at: string }>();
    for (const row of results) map.set(row.lease_id, row);
    return map;
  };

  const leasesOut = async (rows: LeaseRow[]): Promise<ConsoleLeaseItem[]> => {
    const latest = await latestStatusByLease(rows.map((r) => r.id));
    return rows.map((r) => leaseOutWith(r, latest.get(r.id)));
  };

  const leasesFor = async (where: string, ...binds: string[]): Promise<ConsoleLeaseItem[]> => {
    const { results } = await db
      .prepare(`SELECT * FROM leases WHERE ${where} ORDER BY acquired_at`)
      .bind(...binds)
      .all<LeaseRow>();
    return leasesOut(results);
  };

  // 作業カードの成果物: タスクごとの人間向けの成果物を artifacts_task の索引で読み、先頭と総数に分ける。
  // kind の索引を選ぶと人間向けの成果物をすべて読むので、+ で kind の索引を外す
  const artifactBriefsByTask = async (
    taskIds: string[],
  ): Promise<Map<string, ConsoleArtifactBrief[]>> => {
    const map = new Map<string, ConsoleArtifactBrief[]>();
    if (taskIds.length === 0) return map;
    const { results } = await db
      .prepare(
        `SELECT ${ARTIFACT_BRIEF_COLUMNS} FROM artifacts a
         WHERE a.task_id IN (SELECT value FROM json_each(?)) AND +a.kind IN (${HUMAN_KINDS_SQL})
         ORDER BY a.created_at DESC, a.id DESC`,
      )
      .bind(JSON.stringify(taskIds))
      .all<ArtifactBriefRow>();
    for (const row of results) {
      if (!row.task_id) continue;
      const list = map.get(row.task_id) ?? [];
      list.push(artifactBriefOut(row));
      map.set(row.task_id, list);
    }
    return map;
  };

  const leases = async (): Promise<ConsoleLeaseItem[]> => {
    const { results } = await db
      .prepare("SELECT * FROM leases WHERE status = 'active' ORDER BY acquired_at")
      .all<LeaseRow>();
    const taskIds = [...new Set(results.flatMap((r) => (r.task_id ? [r.task_id] : [])))];
    const [items, briefs] = await Promise.all([leasesOut(results), artifactBriefsByTask(taskIds)]);
    return items.map((item) => {
      const all = item.task_id ? (briefs.get(item.task_id) ?? []) : [];
      return {
        ...item,
        artifacts: all.slice(0, LEASE_CARD_ARTIFACTS),
        artifact_total: all.length,
      };
    });
  };

  // 成果物の画面: まとまりの kind で絞り、作った順の新しい順に1ページ。件数は最初のページだけ数える
  const artifacts = async (query: ConsoleArtifactQuery): Promise<ConsoleArtifactPage> => {
    const group: ArtifactGroup = isArtifactGroup(query?.group) ? query.group : "report";
    const kinds = ARTIFACT_GROUP_KINDS[group];
    const rawLimit = Number(query?.limit ?? ARTIFACTS_PAGE_SIZE);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(Math.floor(rawLimit), 100))
      : ARTIFACTS_PAGE_SIZE;
    const projectId =
      typeof query?.project_id === "string" && query.project_id.length > 0
        ? query.project_id
        : null;
    const cursor =
      query?.cursor &&
      typeof query.cursor.created_at === "string" &&
      typeof query.cursor.id === "string"
        ? query.cursor
        : null;
    const conditions = [`a.kind IN (${kinds.map(() => "?").join(", ")})`];
    const binds: unknown[] = [...kinds];
    if (projectId) {
      conditions.push("COALESCE(t.project_id, l.project_id) = ?");
      binds.push(projectId);
    }
    if (cursor) {
      conditions.push("(a.created_at < ? OR (a.created_at = ? AND a.id < ?))");
      binds.push(cursor.created_at, cursor.created_at, cursor.id);
    }
    // プロジェクトで絞らないときは、先にページの行だけを選んでから結ぶ (結ぶ読み取りをページの行数に抑える)
    const page = projectId
      ? `SELECT a.* FROM artifacts a
         LEFT JOIN tasks t ON t.id = a.task_id
         LEFT JOIN leases l ON l.id = a.lease_id
         WHERE ${conditions.join(" AND ")}
         ORDER BY a.created_at DESC, a.id DESC LIMIT ?`
      : `SELECT a.* FROM artifacts a WHERE ${conditions.join(" AND ")}
         ORDER BY a.created_at DESC, a.id DESC LIMIT ?`;
    const listStmt = db
      .prepare(
        `SELECT ${ARTIFACT_BRIEF_COLUMNS}, t.title AS task_title,
           COALESCE(t.project_id, l.project_id) AS project_id, e.name AS executor_name
         FROM (${page}) a
         LEFT JOIN tasks t ON t.id = a.task_id
         LEFT JOIN leases l ON l.id = a.lease_id
         LEFT JOIN executors e ON e.id = l.executor_id
         ORDER BY a.created_at DESC, a.id DESC`,
      )
      .bind(...binds, limit + 1);
    const countStmt = cursor
      ? null
      : projectId
        ? db
            .prepare(
              `SELECT a.kind AS kind, COUNT(*) AS n FROM artifacts a
               LEFT JOIN tasks t ON t.id = a.task_id
               LEFT JOIN leases l ON l.id = a.lease_id
               WHERE a.kind IN (${HUMAN_KINDS_SQL}) AND COALESCE(t.project_id, l.project_id) = ?
               GROUP BY a.kind`,
            )
            .bind(projectId)
        : db.prepare(
            `SELECT kind, COUNT(*) AS n FROM artifacts WHERE kind IN (${HUMAN_KINDS_SQL}) GROUP BY kind`,
          );
    const [{ results }, countResult] = await Promise.all([
      listStmt.all<
        ArtifactBriefRow & {
          task_title: string | null;
          project_id: string | null;
          executor_name: string | null;
        }
      >(),
      countStmt ? countStmt.all<{ kind: string; n: number }>() : Promise.resolve(null),
    ]);
    const rows = results.slice(0, limit);
    const items: ConsoleArtifactListItem[] = rows.map((r) => ({
      ...artifactBriefOut(r),
      task_title: r.task_title ?? null,
      project_id: r.project_id ?? null,
      executor_name: r.executor_name ?? null,
    }));
    let counts: Record<ArtifactGroup, number> | null = null;
    if (countResult) {
      counts = Object.fromEntries(ARTIFACT_GROUPS.map((g) => [g, 0])) as Record<
        ArtifactGroup,
        number
      >;
      for (const c of countResult.results) {
        const g = artifactGroupOf(c.kind);
        if (g) counts[g] += c.n;
      }
    }
    const last = rows.at(-1);
    return {
      items,
      counts,
      next_cursor:
        results.length > limit && last ? { created_at: last.created_at, id: last.id } : null,
    };
  };

  const projects = async (): Promise<ConsoleProjectItem[]> => {
    // FIX-66: 並びは sort_order の順 (同点は id 順)。移行前の行は NULL なので末尾に寄せる
    const { results } = await db
      .prepare(
        "SELECT * FROM projects WHERE status = 'active' ORDER BY sort_order IS NULL, sort_order, id",
      )
      .all<{
        id: string;
        name: string;
        repo: string | null;
        config: string;
        status: string;
        created_at: string;
        updated_at: string;
        emoji: string | null;
        display_name: string | null;
        sort_order: number | null;
        hidden_at: string | null;
      }>();
    return results.map((r) => ({
      ...r,
      config: parseJson(r.config, {}),
      sort_order: r.sort_order ?? 0,
      hidden_at: r.hidden_at ?? null,
    }));
  };

  const pools = async (): Promise<ConsolePoolItem[]> => {
    // FIX-60: 使用数は pool ごとに数えず、GROUP BY の1回でまとめて数える
    const [{ results }, { results: counts }] = await Promise.all([
      db.prepare("SELECT * FROM pools ORDER BY id").all<{
        id: string;
        capacity: number | null;
        paused_until: string | null;
        description: string;
        usage: string | null;
        created_at: string;
        updated_at: string;
      }>(),
      db
        .prepare(
          `SELECT pool_id, COUNT(*) AS n FROM (
             SELECT l.id AS lease_id, a.pool_id AS pool_id FROM leases l JOIN agents a ON a.id = l.agent_id
             WHERE l.status = 'active' AND a.pool_id IS NOT NULL
             UNION
             SELECT l.id AS lease_id, pr.pool_id AS pool_id FROM leases l JOIN providers pr ON pr.id = l.provider_id
             WHERE l.status = 'active' AND pr.pool_id IS NOT NULL
           ) GROUP BY pool_id`,
        )
        .all<{ pool_id: string; n: number }>(),
    ]);
    const activeByPool = new Map(counts.map((c) => [c.pool_id, c.n]));
    return results.map((r) => ({
      ...r,
      usage: r.usage ? (parseJson(r.usage, null) as PoolUsage | null) : null,
      active: activeByPool.get(r.id) ?? 0,
    }));
  };

  type ExecutorRow = {
    id: string;
    kind: string;
    name: string;
    pool_id: string | null;
    capabilities: string;
    max_concurrency: number | null;
    config: string;
    enabled: number;
    sort_order: number;
    created_at: string;
    updated_at: string;
    agent_id?: string | null;
    host_id?: string | null;
  };

  const executorOut = async (r: ExecutorRow, active?: number): Promise<ConsoleExecutorItem> => {
    const config = parseJson<Record<string, unknown>>(r.config, {});
    const sshHost = typeof config.ssh_host === "string" ? config.ssh_host : null;
    const relayHost = relayHostOf(config);
    let activeCount = active;
    if (activeCount === undefined) {
      const row = await db
        .prepare("SELECT COUNT(*) AS n FROM leases WHERE executor_id = ? AND status = 'active'")
        .bind(r.id)
        .first<{ n: number }>();
      activeCount = row?.n ?? 0;
    }
    return {
      id: r.id,
      kind: r.kind,
      name: r.name,
      pool_id: r.pool_id,
      capabilities: parseJson<string[]>(r.capabilities, []),
      max_concurrency: r.max_concurrency,
      config,
      enabled: r.enabled === 1,
      sort_order: r.sort_order,
      active: activeCount,
      created_at: r.created_at,
      updated_at: r.updated_at,
      ssh_host: sshHost,
      // つながりは D1 の relay_agent_status を読む (RelayHub は呼ばない)
      agent_connected: relayHost
        ? await readRelayAgentConnected(db, relayHost).catch(() => false)
        : null,
      agent_id: r.agent_id ?? null,
      host_id: r.host_id ?? null,
    };
  };

  const executors = async (): Promise<ConsoleExecutorItem[]> => {
    // FIX-60: 使用数は GROUP BY の1回。つながりの確認は実行先ごとに並べて聞く
    const [{ results }, { results: counts }] = await Promise.all([
      db.prepare("SELECT * FROM executors ORDER BY sort_order, id").all<ExecutorRow>(),
      db
        .prepare(
          "SELECT executor_id, COUNT(*) AS n FROM leases WHERE status = 'active' GROUP BY executor_id",
        )
        .all<{ executor_id: string; n: number }>(),
    ]);
    const activeByExecutor = new Map(counts.map((c) => [c.executor_id, c.n]));
    return Promise.all(results.map((r) => executorOut(r, activeByExecutor.get(r.id) ?? 0)));
  };

  type AgentRow = {
    id: string;
    kind: string;
    name: string;
    pool_id: string | null;
    needs: string;
    abilities: string;
    max_concurrency: number | null;
    config: string;
    enabled: number;
    sort_order: number;
    created_at: string;
    updated_at: string;
  };
  type HostRow = {
    id: string;
    name: string;
    start: string;
    labels: string;
    labels_reported_at: string | null;
    max_concurrency: number | null;
    one_lease_per_project: number;
    config: string;
    enabled: number;
    sort_order: number;
    created_at: string;
    updated_at: string;
  };

  const hostRows = async (): Promise<HostRow[]> => {
    const { results } = await db
      .prepare("SELECT * FROM hosts ORDER BY sort_order, id")
      .all<HostRow>();
    return results;
  };

  const hostItem = async (r: HostRow, active: number): Promise<ConsoleHostItem> => {
    const config = parseJson<Record<string, unknown>>(r.config, {});
    // つながりは D1 の relay_agent_status を読む。入れ物を作る台は中継が無いので null
    const relayHost = r.start === "relay" ? (relayHostOf(config) ?? r.id) : null;
    return {
      id: r.id,
      name: r.name,
      start: r.start,
      labels: parseJson<string[]>(r.labels, []),
      labels_reported_at: r.labels_reported_at,
      max_concurrency: r.max_concurrency,
      one_lease_per_project: r.one_lease_per_project === 1,
      config,
      enabled: r.enabled === 1,
      sort_order: r.sort_order,
      active,
      connected: relayHost ? await readRelayAgentConnected(db, relayHost).catch(() => false) : null,
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  };

  const hosts = async (): Promise<ConsoleHostItem[]> => {
    // 台の active は Conductor の lease を数えない (台で新しく何も起こさず、空きにも数えない)
    const [rows, { results: counts }] = await Promise.all([
      hostRows(),
      db
        .prepare(
          `SELECT l.host_id AS id, COUNT(*) AS n FROM leases l
           WHERE l.status = 'active' AND l.host_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM agents ca WHERE ca.id = l.agent_id AND ca.kind = 'conductor')
           GROUP BY l.host_id`,
        )
        .all<{ id: string; n: number }>(),
    ]);
    const activeByHost = new Map(counts.map((c) => [c.id, c.n]));
    return Promise.all(rows.map((r) => hostItem(r, activeByHost.get(r.id) ?? 0)));
  };

  const fitHostList = (rows: HostRow[]) =>
    rows.map((h) => ({
      id: h.id,
      labels: parseJson<string[]>(h.labels, []),
      config: parseJson<Record<string, unknown>>(h.config, {}),
    }));

  const agentItem = (
    r: AgentRow,
    active: number,
    fitHosts: ReturnType<typeof fitHostList>,
  ): ConsoleAgentItem => {
    const config = parseJson<Record<string, unknown>>(r.config, {});
    const needs = parseJson<string[]>(r.needs, []);
    return {
      id: r.id,
      kind: r.kind,
      name: r.name,
      pool_id: r.pool_id,
      needs,
      abilities: parseJson<string[]>(r.abilities, []),
      max_concurrency: r.max_concurrency,
      config,
      enabled: r.enabled === 1,
      sort_order: r.sort_order,
      active,
      fit_host_ids: agentFitHostIds({ kind: r.kind, needs, config }, fitHosts),
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  };

  const agents = async (): Promise<ConsoleAgentItem[]> => {
    const [{ results }, { results: counts }, hostList] = await Promise.all([
      db.prepare("SELECT * FROM agents ORDER BY sort_order, id").all<AgentRow>(),
      db
        .prepare(
          "SELECT agent_id AS id, COUNT(*) AS n FROM leases WHERE status = 'active' AND agent_id IS NOT NULL GROUP BY agent_id",
        )
        .all<{ id: string; n: number }>(),
      hostRows(),
    ]);
    const activeByAgent = new Map(counts.map((c) => [c.id, c.n]));
    const fitHosts = fitHostList(hostList);
    return results.map((r) => agentItem(r, activeByAgent.get(r.id) ?? 0, fitHosts));
  };

  const providers = async (): Promise<ConsoleProviderItem[]> => {
    const [{ results }, { results: usage }, hostList] = await Promise.all([
      db.prepare("SELECT * FROM providers ORDER BY sort_order, id").all<{
        id: string;
        name: string;
        pool_id: string | null;
        api_key_file: string;
        enabled: number;
        sort_order: number;
        max_concurrency: number | null;
        created_at: string;
        updated_at: string;
      }>(),
      db
        .prepare(
          `SELECT provider_id AS id,
                  SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS n,
                  MAX(acquired_at) AS at
           FROM leases WHERE provider_id IS NOT NULL GROUP BY provider_id`,
        )
        .all<{ id: string; n: number; at: string | null }>(),
      hostRows(),
    ]);
    const activeByProvider = new Map(usage.map((c) => [c.id, c.n]));
    const lastByProvider = new Map(usage.map((c) => [c.id, c.at]));
    const hostLabels = hostList.map((h) => parseJson<string[]>(h.labels, []));
    return results.map((r) => ({
      id: r.id,
      name: r.name,
      pool_id: r.pool_id,
      enabled: r.enabled === 1,
      sort_order: r.sort_order,
      max_concurrency: r.max_concurrency,
      active: activeByProvider.get(r.id) ?? 0,
      key_host_count: hostLabels.filter((labels) =>
        labels.includes(providerKeyLabel(r.api_key_file)),
      ).length,
      last_used_at: lastByProvider.get(r.id) ?? null,
      created_at: r.created_at,
      updated_at: r.updated_at,
    }));
  };

  // 詳細の経過: そのエージェント／台の lease (閉じたものを含む) の lease.* と worker.status を新しい順に50件。
  // lease は leases_agent_active / leases_host_active (status が先頭) で、出来事は events_lease で引く
  const resourceEvents = async (
    column: "agent_id" | "host_id",
    id: string,
  ): Promise<ConsoleResourceEventItem[]> => {
    const { results: leaseRows } = await db
      .prepare(`SELECT id FROM leases WHERE status IN ('active', 'released') AND ${column} = ?`)
      .bind(id)
      .all<{ id: string }>();
    if (leaseRows.length === 0) return [];
    type ResourceEventRow = EventRow & {
      task_title: string | null;
      agent_id: string | null;
      host_id: string | null;
      executor_id: string | null;
    };
    const allEventRows: ResourceEventRow[] = [];
    const leaseIds = leaseRows.map((l) => l.id);
    for (let i = 0; i < leaseIds.length; i += IN_CHUNK) {
      const chunk = leaseIds.slice(i, i + IN_CHUNK);
      const marks = chunk.map(() => "?").join(",");
      const { results: eventRows } = await db
        .prepare(
          // 索引を任せると events_lease_type を選び、読む行が増える (executor の詳細と同じ)
          `SELECT e.*, t.title AS task_title, l.agent_id AS agent_id, l.host_id AS host_id,
                  l.executor_id AS executor_id
           FROM events AS e INDEXED BY events_lease
           JOIN leases l ON l.id = e.lease_id
           LEFT JOIN tasks t ON t.id = COALESCE(e.task_id, l.task_id)
           WHERE e.lease_id IN (${marks}) AND (e.type LIKE 'lease.%' OR e.type = 'worker.status')
           ORDER BY e.seq DESC LIMIT 50`,
        )
        .bind(...chunk)
        .all<ResourceEventRow>();
      allEventRows.push(...eventRows);
    }
    allEventRows.sort((a, b) => b.seq - a.seq);
    return allEventRows.slice(0, 50).map((r) => ({
      seq: r.seq,
      task_id: r.task_id,
      lease_id: r.lease_id,
      type: r.type,
      payload: parseJson(r.payload, {}),
      created_at: r.created_at,
      task_title: r.task_title ?? null,
      agent_id: r.agent_id ?? null,
      host_id: r.host_id ?? null,
      executor_id: r.executor_id ?? null,
    }));
  };

  const agent = async (id: string): Promise<ConsoleAgentDetail> => {
    const row = await db.prepare("SELECT * FROM agents WHERE id = ?").bind(id).first<AgentRow>();
    if (!row) throw notFound("agent");
    const [activeLeases, hostList, detailEvents] = await Promise.all([
      leasesFor("status = 'active' AND agent_id = ?", id),
      hostRows(),
      resourceEvents("agent_id", id),
    ]);
    return {
      agent: agentItem(row, activeLeases.length, fitHostList(hostList)),
      leases: activeLeases,
      events: detailEvents,
    };
  };

  const host = async (id: string): Promise<ConsoleHostDetail> => {
    const row = await db.prepare("SELECT * FROM hosts WHERE id = ?").bind(id).first<HostRow>();
    if (!row) throw notFound("host");
    const [activeLeases, { results: conductorRows }, detailEvents] = await Promise.all([
      leasesFor("status = 'active' AND host_id = ?", id),
      db.prepare("SELECT id FROM agents WHERE kind = 'conductor'").all<{ id: string }>(),
      resourceEvents("host_id", id),
    ]);
    // 台の active は一覧と同じく Conductor の lease を数えない (作業中の一覧には出す)
    const conductorIds = new Set(conductorRows.map((r) => r.id));
    const active = activeLeases.filter((l) => !(l.agent_id && conductorIds.has(l.agent_id))).length;
    return { host: await hostItem(row, active), leases: activeLeases, events: detailEvents };
  };

  const task = async (id: string): Promise<ConsoleTaskDetail> => {
    const row = await db.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).first<TaskRow>();
    if (!row) throw notFound("task");
    // FIX-60: 本体が引けたら、残り3つは並べて引く
    const [taskLeases, { results: artifactRows }, { results: eventRows }] = await Promise.all([
      // 別のタスクの lease の続きで作った PR も、成果物の lease_id でこのタスクの担当に数える
      leasesFor(
        "task_id = ? OR id IN (SELECT lease_id FROM artifacts WHERE task_id = ? AND lease_id IS NOT NULL)",
        id,
        id,
      ),
      db
        .prepare("SELECT * FROM artifacts WHERE task_id = ? ORDER BY updated_at DESC")
        .bind(id)
        .all<{
          id: string;
          task_id: string | null;
          lease_id: string | null;
          kind: string;
          ref: string;
          state: string | null;
          data: string;
          created_at: string;
          updated_at: string;
        }>(),
      db
        .prepare("SELECT * FROM events WHERE task_id = ? ORDER BY seq DESC LIMIT 30")
        .bind(id)
        .all<EventRow>(),
    ]);
    const artifacts: ConsoleArtifactItem[] = artifactRows.map((r) => ({
      ...r,
      data: parseJson(r.data, {}),
    }));
    return { task: taskOut(row), leases: taskLeases, artifacts, events: eventRows.map(eventOut) };
  };

  const executor = async (id: string): Promise<ConsoleExecutorDetail> => {
    const row = await db
      .prepare("SELECT * FROM executors WHERE id = ?")
      .bind(id)
      .first<ExecutorRow>();
    if (!row) throw notFound("executor");
    // FIX-60: 実行中の lease と全 lease の id は並べて引く
    const [activeLeases, { results: allLeaseRows }] = await Promise.all([
      leasesFor("executor_id = ? AND status = 'active'", id),
      db.prepare("SELECT id FROM leases WHERE executor_id = ?").bind(id).all<{ id: string }>(),
    ]);
    let detailEvents: ConsoleEventItem[] = [];
    if (allLeaseRows.length > 0) {
      // D1 の上限 (1文100個) に当たらないよう90件ずつ引き、seq の新しい順に30件へ絞る
      const allEventRows: EventRow[] = [];
      const leaseIds = allLeaseRows.map((l) => l.id);
      for (let i = 0; i < leaseIds.length; i += IN_CHUNK) {
        const chunk = leaseIds.slice(i, i + IN_CHUNK);
        const marks = chunk.map(() => "?").join(",");
        const { results: eventRows } = await db
          .prepare(
            // 索引を任せると events_lease_type を選び、手元の計測で読む行が events_lease の倍を超える
            `SELECT * FROM events INDEXED BY events_lease WHERE lease_id IN (${marks}) AND (type LIKE 'lease.%' OR type = 'worker.status') ORDER BY seq DESC LIMIT 30`,
          )
          .bind(...chunk)
          .all<EventRow>();
        allEventRows.push(...eventRows);
      }
      allEventRows.sort((a, b) => b.seq - a.seq);
      detailEvents = allEventRows.slice(0, 30).map(eventOut);
    }
    return { executor: await executorOut(row), leases: activeLeases, events: detailEvents };
  };

  const prs = async (): Promise<ConsolePrItem[]> => {
    // COALESCE(state, 'open') NOT IN ('merged', 'closed') と同じ意味を、artifacts_kind_state の範囲の OR で書く
    const { results } = await db
      .prepare(
        `SELECT a.id, a.ref, a.state, a.task_id, a.lease_id, a.updated_at, t.title AS task_title,
                COALESCE(json_extract(a.data, '$.project_id'), t.project_id) AS project_id,
                COALESCE(pa.repo, p.repo) AS project_repo,
                json_extract(a.data, '$.title') AS title, json_extract(a.data, '$.url') AS url,
                json_extract(a.data, '$.draft') AS draft, json_extract(a.data, '$.ci') AS ci
         FROM artifacts a
         LEFT JOIN tasks t ON t.id = a.task_id
         LEFT JOIN projects p ON p.id = t.project_id
         LEFT JOIN projects pa ON pa.id = json_extract(a.data, '$.project_id')
         WHERE (a.kind = 'pr' AND a.state IS NULL) OR (a.kind = 'pr' AND a.state < 'closed')
           OR (a.kind = 'pr' AND a.state > 'closed' AND a.state < 'merged')
           OR (a.kind = 'pr' AND a.state > 'merged')
         ORDER BY +a.updated_at DESC`,
      )
      .all<Omit<ConsolePrItem, "draft"> & { draft: number | null }>();
    // 作業パネルのレビュー待ちは開いている PR をすべて並べる。json_extract の真偽は 1 / 0 で返る
    return results.map((r) => ({
      ...r,
      title: r.title || null,
      url: r.url || null,
      draft: r.draft === 1,
      ci: r.ci ?? null,
    }));
  };

  const events = async (): Promise<ConsoleEventItem[]> => {
    const { results } = await db
      .prepare("SELECT * FROM events WHERE type != 'conductor.wake' ORDER BY seq DESC LIMIT 30")
      .all<EventRow>();
    return results.map(eventOut);
  };

  const conductorWakes = async (): Promise<ConductorWakeStats> => {
    const since = jstDayStart(new Date());
    const row = await db
      .prepare(
        "SELECT COUNT(*) AS n FROM events WHERE type = 'conductor.wake' AND created_at >= ? AND json_extract(payload, '$.route') = 'submit'",
      )
      .bind(since)
      .first<{ n: number }>();
    return { today: row?.n ?? 0, since };
  };

  const postMessage = async (input: ConsoleMessageCreate): Promise<ConsoleMessage> => {
    const parsed = consoleMessageCreateSchema.parse(input);
    // CN-26: 添付は実バイトで大きさを判定し、1.5MBを超えたら 413 で断る
    const decoded = decodeAttachments(parsed.attachments);
    const id = generateId("console");
    const ts = now();
    await db
      .prepare(
        "INSERT INTO console_messages (id, action, ref, text, created_at, picked_at, source) VALUES (?, ?, ?, ?, ?, NULL, 'console')",
      )
      .bind(id, parsed.action, parsed.ref ?? null, parsed.text ?? null, ts)
      .run();
    const metas: ConsoleAttachmentMeta[] = await insertAttachments(db, "message", id, decoded, ts);
    // FIX-56: answer を受けたら、その場で agenda を done にする。Conductor が
    // qt_agenda_update するまで open のままだと、読み直したスナップショットの
    // 判断待ちに残り、決めた判断がまた出てしまう。伝言自体は今までどおり残す
    if (parsed.action === "answer" && parsed.ref) {
      const ag = await db
        .prepare("SELECT kind, status, ref FROM agenda WHERE id = ?")
        .bind(parsed.ref)
        .first<{ kind: string; status: string; ref: string | null }>();
      if (ag?.kind === "question_to_human" && ag.status === "open") {
        // 知らせは postMessage の最後の notifyInbox が1回出すので、ここでは inbox を渡さない
        await writeWaiting(taskEnv, async (writeRow) => {
          await writeRow({
            kind: "agenda-update",
            id: parsed.ref as string,
            status: "done",
            resolvedAt: ts,
            updatedAt: ts,
          });
          await syncHumanWait(taskEnv, ag.ref);
        });
      }
    }
    // 人の手の作業のタスクへの go で文が済んだことを言うなら、その発言を human_done として
    // 自動で登録して完了にする。見分けと文の判定は core の1か所ずつで決める。
    // ボールを移すと human_action が消えるので、見分けは移す前に済ませる
    const humanData =
      parsed.action === "go" && parsed.ref ? await humanActionTaskData(db, parsed.ref) : null;
    const humanDone =
      humanData !== null &&
      isHumanDoneText(
        parsed.text,
        typeof humanData.done_label === "string" ? humanData.done_label : null,
      );
    // 人間がタスクに返信・完了にするを送ったらボールは Conductor に移る。「詳しく聞く」はまだ決めていないので移さない
    const replied =
      parsed.action === "go" || (parsed.action === "note" && !isAskAboutText(parsed.text));
    if (replied && parsed.ref) {
      await passBallToConductor(db, parsed.ref, ts);
    }
    if (humanDone && parsed.ref) {
      await registerHumanDoneArtifact(taskEnv, { taskId: parsed.ref, ref: id });
    }
    const row = await db
      .prepare("SELECT * FROM console_messages WHERE id = ?")
      .bind(id)
      .first<ConsoleMessageRow>();
    const message = consoleMessageOut(row as ConsoleMessageRow, metas);
    // CN-12 (1): 行を足したあと ConsoleInbox に知らせ、待ち受けている Conductor を起こす
    if (notifyInbox) await notifyInbox().catch(() => undefined);
    return message;
  };

  // CN-29: answer の取り消し。最新の answer 伝言と添付を消し、agenda を open に戻す
  const unanswer = async (ref: string): Promise<{ ok: boolean }> => {
    const row = await db
      .prepare(
        "SELECT id FROM console_messages WHERE action = 'answer' AND ref = ? ORDER BY created_at DESC LIMIT 1",
      )
      .bind(ref)
      .first<{ id: string }>();
    if (!row) return { ok: false };
    await db.prepare("DELETE FROM console_attachments WHERE message_id = ?").bind(row.id).run();
    await db.prepare("DELETE FROM console_messages WHERE id = ?").bind(row.id).run();
    const card = await db
      .prepare("SELECT ref FROM agenda WHERE id = ?")
      .bind(ref)
      .first<{ ref: string | null }>();
    // 知らせは unanswer の最後の notifyInbox が1回出すので、ここでは inbox を渡さない
    await writeWaiting(taskEnv, async (writeRow) => {
      await writeRow({
        kind: "agenda-update",
        id: ref,
        status: "open",
        resolvedAt: null,
        updatedAt: now(),
      });
      await syncHumanWait(taskEnv, card?.ref);
    });
    if (notifyInbox) await notifyInbox().catch(() => undefined);
    return { ok: true };
  };

  // FIX-58: プロジェクトの目印 (絵文字1つ) と表示名 (最大40字) だけを変える。
  // id と repo は変えない。空 (null / 空文字) は「無し」として保存する
  const updateProjectLabel = async (
    id: string,
    input: { emoji: string | null; display_name: string | null },
  ): Promise<{ ok: boolean }> => {
    const emoji = input.emoji?.trim() ? input.emoji.trim() : null;
    if (emoji !== null) {
      const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
      if ([...segmenter.segment(emoji)].length !== 1) {
        throw new Error("目印は絵文字1つだけにしてください");
      }
    }
    const displayName = input.display_name?.trim() ? input.display_name.trim() : null;
    if (displayName !== null && [...displayName].length > 40) {
      throw new Error("表示名は40字までにしてください");
    }
    const row = await db.prepare("SELECT id FROM projects WHERE id = ?").bind(id).first();
    if (!row) return { ok: false };
    await db
      .prepare("UPDATE projects SET emoji = ?, display_name = ?, updated_at = ? WHERE id = ?")
      .bind(emoji, displayName, now(), id)
      .run();
    if (notifyInbox) await notifyInbox().catch(() => undefined);
    return { ok: true };
  };

  // FIX-66: プロジェクトの並びをまとめて保存する。渡された順に 10, 20, 30… と振り直す。
  // 渡されなかったプロジェクトは触らない
  const reorderProjects = async (ids: string[]): Promise<{ ok: boolean }> => {
    if (!Array.isArray(ids) || ids.length === 0 || ids.some((x) => typeof x !== "string")) {
      throw new Error("並びの指定が不正です");
    }
    const unique = [...new Set(ids)];
    const statements = unique.map((id, i) =>
      db.prepare("UPDATE projects SET sort_order = ? WHERE id = ?").bind((i + 1) * 10, id),
    );
    await db.batch(statements);
    if (notifyInbox) await notifyInbox().catch(() => undefined);
    return { ok: true };
  };

  // 左の一覧から隠す・戻す。sort_order は触らないので、戻すと元の位置に出る
  const setProjectHidden = async (id: string, hidden: boolean): Promise<{ ok: boolean }> => {
    if (typeof hidden !== "boolean") throw new Error("hidden の指定が不正です");
    const row = await db.prepare("SELECT id FROM projects WHERE id = ?").bind(id).first();
    if (!row) return { ok: false };
    await db
      .prepare("UPDATE projects SET hidden_at = ?, updated_at = ? WHERE id = ?")
      .bind(hidden ? now() : null, now(), id)
      .run();
    if (notifyInbox) await notifyInbox().catch(() => undefined);
    return { ok: true };
  };

  // 実行先・エージェント・台の使う／使わない・同時に動かせる数。どちらも必須で、欠けていれば項目の名前を付けて断る
  // (補わない。上限なしは max_concurrency: null で明示する)。
  // 使わないにしても動いている lease は止めない (新しい lease を取らないだけ)
  const updateSettings = async (
    table: "executors" | "agents" | "hosts" | "providers",
    id: string,
    input: { enabled?: unknown; max_concurrency?: unknown },
  ): Promise<{ ok: boolean }> => {
    const missing = (["enabled", "max_concurrency"] as const).filter((k) => input[k] === undefined);
    if (missing.length > 0) throw new Error(`指定がありません: ${missing.join(", ")}`);
    if (typeof input.enabled !== "boolean") throw new Error("enabled の指定が不正です");
    const max = input.max_concurrency;
    if (
      max !== null &&
      !(typeof max === "number" && Number.isInteger(max) && max >= 1 && max <= 99)
    ) {
      throw new Error("同時に動かせる数の指定が不正です");
    }
    const row = await db.prepare(`SELECT id FROM ${table} WHERE id = ?`).bind(id).first();
    if (!row) return { ok: false };
    await db
      .prepare(`UPDATE ${table} SET enabled = ?, max_concurrency = ?, updated_at = ? WHERE id = ?`)
      .bind(input.enabled ? 1 : 0, max, now(), id)
      .run();
    if (notifyInbox) await notifyInbox().catch(() => undefined);
    return { ok: true };
  };

  const updateExecutorSettings = (
    id: string,
    input: { enabled?: unknown; max_concurrency?: unknown },
  ): Promise<{ ok: boolean }> => updateSettings("executors", id, input);

  // エージェントと台の使う／使わない・同時に動かせる数 (リソース画面の「…」)
  const updateAgentSettings = (
    id: string,
    input: { enabled?: unknown; max_concurrency?: unknown },
  ): Promise<{ ok: boolean }> => updateSettings("agents", id, input);

  const updateHostSettings = (
    id: string,
    input: { enabled?: unknown; max_concurrency?: unknown },
  ): Promise<{ ok: boolean }> => updateSettings("hosts", id, input);

  const updateProviderSettings = (
    id: string,
    input: { enabled?: unknown; max_concurrency?: unknown },
  ): Promise<{ ok: boolean }> => updateSettings("providers", id, input);

  // 優先の順をまとめて保存する (10, 20, 30… に振り直す)。
  // すべての行をちょうど1回ずつ並べさせる。抜けた実行先の順を前のまま残さない
  const reorderRows = async (
    table: "executors" | "agents" | "hosts" | "providers",
    label: string,
    ids: string[],
  ): Promise<{ ok: boolean }> => {
    if (!Array.isArray(ids) || ids.length === 0 || ids.some((x) => typeof x !== "string")) {
      throw new Error("並びの指定が不正です");
    }
    const { results: all } = await db.prepare(`SELECT id FROM ${table}`).all<{ id: string }>();
    const known = new Set(all.map((r) => r.id));
    const unique = [...new Set(ids)];
    const missing = [...known].filter((id) => !unique.includes(id));
    const unknown = unique.filter((id) => !known.has(id));
    if (unique.length !== ids.length || missing.length > 0 || unknown.length > 0) {
      throw new Error(
        `並びの指定が不正です (すべての${label}を1回ずつ並べる。抜け: ${missing.join(", ") || "なし"}、知らない: ${unknown.join(", ") || "なし"})`,
      );
    }
    const statements = unique.map((id, i) =>
      db.prepare(`UPDATE ${table} SET sort_order = ? WHERE id = ?`).bind((i + 1) * 10, id),
    );
    await db.batch(statements);
    if (notifyInbox) await notifyInbox().catch(() => undefined);
    return { ok: true };
  };

  const reorderExecutors = (ids: string[]): Promise<{ ok: boolean }> =>
    reorderRows("executors", "実行先", ids);
  const reorderAgents = (ids: string[]): Promise<{ ok: boolean }> =>
    reorderRows("agents", "エージェント", ids);
  const reorderHosts = (ids: string[]): Promise<{ ok: boolean }> => reorderRows("hosts", "台", ids);
  const reorderProviders = (ids: string[]): Promise<{ ok: boolean }> =>
    reorderRows("providers", "提供先", ids);

  const attachment = async (id: string): Promise<ConsoleAttachmentData | null> =>
    getConsoleAttachment(db, id);

  // CN-25: Console の長い待ち受け。最大25秒で空 (false) を返す
  const waitForChange = async (timeoutMs: number): Promise<boolean> => {
    if (!waitInbox) return false;
    const clamped = Math.max(0, Math.min(Math.floor(timeoutMs) || 0, 25_000));
    if (clamped <= 0) return false;
    return waitInbox(clamped);
  };

  // 左の一覧の件数は snapshot ごとに引くので、memory_reviews_status の索引だけで数える
  const memoryReviewCount = async (): Promise<number> => {
    const row = await db
      .prepare("SELECT COUNT(*) AS n FROM memory_reviews WHERE status = 'open'")
      .first<{ n: number }>();
    return row?.n ?? 0;
  };

  // 記憶の画面を開いたときだけ引く (snapshot には入れない)
  const memoryData = async (): Promise<ConsoleMemoryData> => {
    const [{ results: memories }, { results: reviews }, { results: waiting }, organizerRun] =
      await Promise.all([
        db
          .prepare(
            "SELECT id, scope, kind, content, source_kind, quote, status, supersedes, change_reason, created_at FROM memories WHERE status IN ('active', 'superseded') ORDER BY created_at DESC LIMIT 2000",
          )
          .all<ConsoleMemoryItem>(),
        db
          .prepare(
            "SELECT id, kind, scope, title, why, memory_ids, proposal, created_at FROM memory_reviews WHERE status = 'open' AND kind != 'instruction' ORDER BY created_at LIMIT 100",
          )
          .all<Omit<ConsoleMemoryReviewItem, "memory_ids"> & { memory_ids: string }>(),
        db
          .prepare(
            "SELECT id, kind, title, instruction, memory_ids, answered_at FROM memory_reviews WHERE status = 'answered' ORDER BY answered_at DESC LIMIT 100",
          )
          .all<Omit<ConsoleMemoryWaitingItem, "memory_ids"> & { memory_ids: string }>(),
        // 整理役のカード: 直近の整理の記録は artifacts_kind_created で1行だけ読む
        db
          .prepare(
            "SELECT created_at, data FROM artifacts WHERE kind = 'organizer_run' ORDER BY created_at DESC LIMIT 1",
          )
          .first<{ created_at: string; data: string }>(),
      ]);
    let organizer: ConsoleMemoryData["organizer"] = null;
    if (organizerRun) {
      const runData = parseJson<Record<string, unknown>>(organizerRun.data, {});
      // その後に足した記憶: memories_status_created (status, created_at) の索引で数える
      const added = await db
        .prepare(
          "SELECT COUNT(*) AS n FROM memories WHERE status IN ('active', 'superseded') AND created_at > ?",
        )
        .bind(organizerRun.created_at)
        .first<{ n: number }>();
      organizer = {
        last_run_at: organizerRun.created_at,
        trigger: typeof runData.trigger === "string" ? runData.trigger : null,
        changed: Array.isArray(runData.changed) ? runData.changed.length : 0,
        reviews: Array.isArray(runData.reviews) ? runData.reviews.length : 0,
        added_since: added?.n ?? 0,
      };
    }
    return {
      memories,
      reviews: reviews.map((r) => ({ ...r, memory_ids: parseJson<string[]>(r.memory_ids, []) })),
      waiting: waiting.map((r) => ({ ...r, memory_ids: parseJson<string[]>(r.memory_ids, []) })),
      organizer,
    };
  };

  const runDreaming = async () => runDreamingOnDemand({ DB: db } as Env);

  const answerReview = async (
    id: string,
    input: ConsoleMemoryReviewAnswer,
  ): Promise<{ ok: boolean }> => {
    await answerMemoryReview(db, id, input);
    if (notifyInbox) await notifyInbox().catch(() => undefined);
    return { ok: true };
  };

  const memoryInstruction = async (memoryId: string, text: string): Promise<{ ok: boolean }> => {
    await addMemoryInstruction(db, memoryId, { text });
    if (notifyInbox) await notifyInbox().catch(() => undefined);
    return { ok: true };
  };

  const addMemory = async (input: ConsoleMemoryCreate): Promise<{ id: string }> => {
    const created = await createMemory(db, {
      content: input.content,
      kind: input.kind,
      scope: input.scope,
      source: "console",
      source_kind: "human",
    });
    return { id: created.id };
  };

  const deleteMemory = async (id: string): Promise<{ ok: boolean }> => {
    await patchMemory(db, id, { status: "deleted" });
    return { ok: true };
  };

  // PATCH /v1/tasks/:id の取り消しと同じ直し。出来事を残し、状態は状態機械で決め直す
  const cancelTask = async (id: string): Promise<{ ok: boolean }> => {
    const task = await getTask(db, id);
    if (task.status !== "cancelled") {
      await addEvent(db, { taskId: task.id }, "task.cancelled", {});
      await syncHumanWait(taskEnv, task.id);
    }
    if (notifyInbox) await notifyInbox().catch(() => undefined);
    return { ok: true };
  };

  // FIX-60: 12個の問い合わせを1つずつ順に待つと本番で数秒かかる。全て並べて引く
  const snapshot = async (): Promise<ConsoleSnapshot> => {
    const [
      summaryR,
      agendaR,
      decidedR,
      tasksR,
      leasesR,
      prsR,
      eventsR,
      conversationR,
      conductorR,
      projectsR,
      executorsR,
      poolsR,
      agentsR,
      hostsR,
      providersR,
      wakesR,
      memoryReviewR,
      agendaOpenCountR,
    ] = await Promise.all([
      summary(),
      agenda(),
      decidedAgenda(),
      tasks(),
      leases(),
      prs(),
      events(),
      getConversation(db),
      getConductorState(db),
      projects(),
      executors(),
      pools(),
      agents(),
      hosts(),
      providers(),
      conductorWakes(),
      memoryReviewCount(),
      agendaOpenCount(),
    ]);
    return {
      summary: summaryR,
      agenda: agendaR,
      decided_agenda: decidedR,
      tasks: tasksR,
      leases: leasesR,
      prs: prsR,
      events: eventsR,
      conversation: conversationR,
      conductor: conductorR,
      projects: projectsR,
      executors: executorsR,
      pools: poolsR,
      agents: agentsR,
      hosts: hostsR,
      providers: providersR,
      conductor_wakes: wakesR,
      memory_review_count: memoryReviewR,
      agenda_open_count: agendaOpenCountR,
    };
  };

  return {
    summary,
    agenda,
    agendaList,
    tasks,
    finishedTasks,
    leases,
    prs,
    events,
    projects,
    executors,
    pools,
    agents,
    hosts,
    providers,
    task,
    executor,
    agent,
    host,
    searchTasks,
    snapshot,
    conversationBefore: (before: ConsoleConversationCursor, limit: number) =>
      getConversationBefore(db, before, limit),
    postMessage,
    unanswer,
    updateProjectLabel,
    reorderProjects,
    setProjectHidden,
    updateExecutorSettings,
    reorderExecutors,
    reorderAgents,
    reorderHosts,
    reorderProviders,
    updateAgentSettings,
    updateHostSettings,
    updateProviderSettings,
    attachment,
    waitForChange,
    memoryData,
    runDreaming,
    answerMemoryReview: answerReview,
    memoryInstruction,
    addMemory,
    deleteMemory,
    cancelTask,
    conductorPower,
    artifacts,
  };
}

/** Conductor 用の一覧 (CN-07)。pending=1 なら未 pick だけを古い順に返す */
export async function listConsoleMessages(
  db: D1Database,
  pendingOnly: boolean,
): Promise<ConsoleMessage[]> {
  const { results } = pendingOnly
    ? await db
        .prepare("SELECT * FROM console_messages WHERE picked_at IS NULL ORDER BY created_at ASC")
        .all<ConsoleMessageRow>()
    : await db
        .prepare("SELECT * FROM console_messages ORDER BY created_at DESC LIMIT 50")
        .all<ConsoleMessageRow>();
  const metas = await attachmentMetasFor(
    db,
    results.map((r) => r.id),
  );
  return results.map((r) => consoleMessageOut(r, metas.get(r.id) ?? []));
}

/** 人間の発言を id で1件読む。無ければ null */
export async function getConsoleMessage(
  db: D1Database,
  id: string,
): Promise<ConsoleMessage | null> {
  const row = await db
    .prepare("SELECT * FROM console_messages WHERE id = ?")
    .bind(id)
    .first<ConsoleMessageRow>();
  if (!row) return null;
  const metas = await attachmentMetasFor(db, [row.id]);
  return consoleMessageOut(row, metas.get(row.id) ?? []);
}

/** pick は1回だけ効く (CN-07, CN-08)。すでに pick 済みなら already_exists (409) */
export async function pickConsoleMessage(db: D1Database, id: string): Promise<ConsoleMessage> {
  const row = await db
    .prepare("SELECT * FROM console_messages WHERE id = ?")
    .bind(id)
    .first<ConsoleMessageRow>();
  if (!row) throw notFound("console message");
  const res = await db
    .prepare("UPDATE console_messages SET picked_at = ? WHERE id = ? AND picked_at IS NULL")
    .bind(now(), id)
    .run();
  if (!res.meta?.changes) {
    throw new ApiError("already_exists", "console message is already picked", { id });
  }
  const updated = await db
    .prepare("SELECT * FROM console_messages WHERE id = ?")
    .bind(id)
    .first<ConsoleMessageRow>();
  const metas = await attachmentMetasFor(db, [id]);
  return consoleMessageOut(updated as ConsoleMessageRow, metas.get(id) ?? []);
}

/** 伝言が Conductor の会話に入った時刻を記録する。冪等: 最初の時刻だけを残す */
export async function markConsoleMessageDelivered(
  db: D1Database,
  id: string,
): Promise<ConsoleMessage> {
  const row = await db
    .prepare("SELECT * FROM console_messages WHERE id = ?")
    .bind(id)
    .first<ConsoleMessageRow>();
  if (!row) throw notFound("console message");
  await db
    .prepare(
      "UPDATE console_messages SET delivered_at = COALESCE(delivered_at, ?), delivery_failed_at = NULL WHERE id = ?",
    )
    .bind(now(), id)
    .run();
  const updated = await db
    .prepare("SELECT * FROM console_messages WHERE id = ?")
    .bind(id)
    .first<ConsoleMessageRow>();
  const metas = await attachmentMetasFor(db, [id]);
  return consoleMessageOut(updated as ConsoleMessageRow, metas.get(id) ?? []);
}

/** 渡し直しを諦めた伝言に失敗を記録する。届いた伝言には失敗を付けない */
export async function markConsoleMessageDeliveryFailed(
  db: D1Database,
  id: string,
): Promise<ConsoleMessage> {
  const row = await db
    .prepare("SELECT * FROM console_messages WHERE id = ?")
    .bind(id)
    .first<ConsoleMessageRow>();
  if (!row) throw notFound("console message");
  await db
    .prepare(
      "UPDATE console_messages SET delivery_failed_at = COALESCE(delivery_failed_at, ?) WHERE id = ? AND delivered_at IS NULL",
    )
    .bind(now(), id)
    .run();
  const updated = await db
    .prepare("SELECT * FROM console_messages WHERE id = ?")
    .bind(id)
    .first<ConsoleMessageRow>();
  const metas = await attachmentMetasFor(db, [id]);
  return consoleMessageOut(updated as ConsoleMessageRow, metas.get(id) ?? []);
}
