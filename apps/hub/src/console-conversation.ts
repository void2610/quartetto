import {
  conductorStateUpdateSchema,
  consoleChatMessageCreateSchema,
  consoleMessageCreateSchema,
  consoleReplyCreateSchema,
  generateId,
} from "@quartetto/core";
import {
  type ConductorState,
  type ConductorStateUpdate,
  type ConsoleAttachmentMeta,
  type ConsoleChatMessageCreate,
  type ConsoleConversationCursor,
  type ConsoleConversationItem,
  type ConsoleConversationPage,
  type ConsoleMessage,
  type ConsoleMessageCreate,
  type ConsoleReply,
  type ConsoleReplyCreate,
  buildConversation,
  isAskAboutText,
} from "@quartetto/core/pure/console";
import { isHumanDoneText } from "@quartetto/core/pure/deliverable";
import { attachmentMetasFor, decodeAttachments, insertAttachments } from "./attachments.js";
import { now, parseJson, stringifyJson } from "./db/helpers.js";
import type { Env } from "./env.js";
import { ApiError, notFound } from "./errors.js";
import { humanActionTaskData, registerHumanDoneArtifact, syncHumanWait } from "./task-state.js";
import { writeTask } from "./task-write.js";
import { writeWaiting } from "./waiting-write.js";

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
async function passBallToConductor(
  db: D1Database,
  ref: string,
  ts: string,
  scheduleTaskEvent?: Env["scheduleTaskEvent"],
): Promise<void> {
  const task = await db
    .prepare("SELECT data FROM tasks WHERE id = ?")
    .bind(ref)
    .first<{ data: string }>();
  if (!task) return;
  const data = parseJson<Record<string, unknown>>(task.data, {});
  if (data.waiting_on !== "human") return;
  const { human_action: _done, ...rest } = data;
  // 知らせは呼び出し側 (postMessage) の notifyInbox が最後に1回出すので、ここでは inbox を渡さない
  await writeTask({ DB: db, scheduleTaskEvent }, async (writeRow) => {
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

export function messageActions(
  db: D1Database,
  notifyInbox?: () => Promise<void>,
  scheduleTaskEvent?: Env["scheduleTaskEvent"],
) {
  // タスクの行の書き込みは writeTask を通す。知らせは各操作の最後の notifyInbox が1回出すので inbox は渡さない
  const taskEnv = { DB: db, scheduleTaskEvent };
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
      await passBallToConductor(db, parsed.ref, ts, scheduleTaskEvent);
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

  return { postMessage, unanswer };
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
