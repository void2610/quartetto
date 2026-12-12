import {
  AGENDA_LIST_PAGE_SIZE,
  type ConsoleAgendaChange,
  type ConsoleAgendaItem,
  type ConsoleAgendaListItem,
  type ConsoleAgendaListPage,
  type ConsoleAgendaListQuery,
} from "@quartetto/core/pure/console";
import { z } from "zod";
import { attachmentMetasFor } from "./attachments.js";
import { now } from "./db/helpers.js";
import { agendaOut } from "./routes/records.js";
import { AGENDA_LIST_KINDS_SQL, writeWaiting } from "./waiting-write.js";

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

const version = { id: z.string().min(1), updated_at: z.string().datetime() };
const changeSchema = z.discriminatedUnion("action", [
  z.object({ ...version, action: z.literal("delete"), status: z.enum(["open", "done"]) }).strict(),
  z
    .object({
      ...version,
      action: z.literal("remind"),
      at: z.union([z.literal("now"), z.string().datetime()]),
    })
    .strict(),
  z.object({ ...version, action: z.literal("clear") }).strict(),
]);

export function agendaQueries(db: D1Database, notifyInbox?: () => Promise<void>) {
  const changeAgenda = async (input: ConsoleAgendaChange) => {
    const parsed = changeSchema.safeParse(input);
    if (!parsed.success) throw new Error("確認事項の操作または日時が不正です。");
    const change = parsed.data;
    const ts = Date.now();
    const updatedAt = new Date(Math.max(ts, Date.parse(change.updated_at) + 1)).toISOString();
    let dueAt: string | null = null;
    if (change.action === "remind") {
      if (change.at === "now") dueAt = new Date(ts).toISOString();
      else {
        const at = Date.parse(change.at);
        if (!Number.isFinite(at) || at <= ts)
          throw new Error("現在より後の日時を指定してください。");
        dueAt = new Date(at).toISOString();
      }
    }
    await writeWaiting({ DB: db }, (write) =>
      write({
        kind: "agenda-manage",
        id: change.id,
        version: change.updated_at,
        updatedAt,
        expected: change.action === "delete" ? change.status : "open",
        change: change.action === "delete" ? { action: "delete" } : { action: "remind", dueAt },
      }),
    );
    if (notifyInbox) await notifyInbox().catch(() => undefined);
    return { ok: true as const };
  };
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

  // 確認事項の画面 (Agenda.dc.html): 判断のカード以外の確認事項を状態ごとに30件ずつ返す。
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

  // 左の一覧の「確認事項」の件数。kind ごとの索引 (agenda_kind_status_resolved) で数える
  const agendaOpenCount = async (): Promise<number> => {
    const row = await db
      .prepare(
        `SELECT COUNT(*) AS n FROM agenda WHERE kind IN ${AGENDA_LIST_KINDS_SQL} AND status = 'open'`,
      )
      .first<{ n: number }>();
    return row?.n ?? 0;
  };

  return { changeAgenda, agenda, decidedAgenda, agendaList, agendaOpenCount };
}
