import { consoleMessageCreateSchema, generateId } from "@quartetto/core";
// Console の RPC の本体 (15節, CN-03, CN-05, CN-06)。
// ConsoleApi (WorkerEntrypoint) はこれへの薄いラッパーで、テストはこの関数群を直接使う。
// 読み取りは既存の Hub のクエリと同じ形を返し、書き込みは console_messages への追加だけ。
import type {
  ConsoleAgendaItem,
  ConsoleApiShape,
  ConsoleEventItem,
  ConsoleLeaseItem,
  ConsoleMessage,
  ConsoleMessageCreate,
  ConsolePrItem,
  ConsoleSnapshot,
  ConsoleTaskItem,
} from "@quartetto/core/pure/console";
import type { SummaryResponse } from "@quartetto/core/pure/summary";
import { now, parseJson } from "./db/helpers.js";
import { ApiError, notFound } from "./errors.js";
import { NEEDS_ATTENTION_STATES, agendaOut } from "./routes/records.js";
import { buildSummary } from "./routes/system.js";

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
}

export const consoleMessageOut = (r: ConsoleMessageRow): ConsoleMessage => ({
  id: r.id,
  action: r.action as ConsoleMessage["action"],
  ref: r.ref,
  text: r.text,
  created_at: r.created_at,
  picked_at: r.picked_at,
});

export function createConsoleService(db: D1Database): ConsoleApiShape {
  const summary = (): Promise<SummaryResponse> => buildSummary(db);

  const agenda = async (): Promise<ConsoleAgendaItem[]> => {
    const { results } = await db
      .prepare("SELECT * FROM agenda WHERE status = 'open' ORDER BY due_at, created_at")
      .all<AgendaRowFull>();
    return results.map((r) => agendaOut(r) as ConsoleAgendaItem);
  };

  const tasks = async (): Promise<ConsoleTaskItem[]> => {
    const { results } = await db
      .prepare(
        "SELECT * FROM tasks WHERE status NOT IN ('done', 'cancelled') ORDER BY updated_at DESC",
      )
      .all<{
        id: string;
        project_id: string | null;
        parent_id: string | null;
        title: string;
        status: string;
        notes: string;
        data: string;
        created_at: string;
        updated_at: string;
      }>();
    return results.map((r) => ({ ...r, data: parseJson(r.data, {}) }));
  };

  const leases = async (): Promise<ConsoleLeaseItem[]> => {
    const { results } = await db
      .prepare("SELECT * FROM leases WHERE status = 'active' ORDER BY acquired_at")
      .all<{
        id: string;
        executor_id: string;
        project_id: string;
        task_id: string | null;
        status: string;
        external_ref: string;
        acquired_at: string;
        updated_at: string;
      }>();
    const out: ConsoleLeaseItem[] = [];
    for (const r of results) {
      // それぞれの最新の worker.status (CN-05)
      const ev = await db
        .prepare(
          "SELECT payload FROM events WHERE lease_id = ? AND type = 'worker.status' ORDER BY seq DESC LIMIT 1",
        )
        .bind(r.id)
        .first<{ payload: string }>();
      const payload = ev ? parseJson<Record<string, unknown>>(ev.payload, {}) : {};
      out.push({
        id: r.id,
        executor_id: r.executor_id,
        project_id: r.project_id,
        task_id: r.task_id,
        status: r.status,
        external_ref: parseJson(r.external_ref, {}),
        acquired_at: r.acquired_at,
        updated_at: r.updated_at,
        latest_worker_status: typeof payload.state === "string" ? payload.state : null,
      });
    }
    return out;
  };

  const prs = async (): Promise<ConsolePrItem[]> => {
    const { results } = await db
      .prepare(
        `SELECT a.id, a.ref, a.state, a.task_id, a.lease_id, a.updated_at, t.title AS task_title,
                COALESCE(json_extract(a.data, '$.project_id'), t.project_id) AS project_id,
                COALESCE(pa.repo, p.repo) AS project_repo
         FROM artifacts a
         LEFT JOIN tasks t ON t.id = a.task_id
         LEFT JOIN projects p ON p.id = t.project_id
         LEFT JOIN projects pa ON pa.id = json_extract(a.data, '$.project_id')
         WHERE a.kind = 'pr' AND a.state IN (${NEEDS_ATTENTION_STATES.map(() => "?").join(",")})
         ORDER BY a.updated_at DESC`,
      )
      .bind(...NEEDS_ATTENTION_STATES)
      .all<ConsolePrItem>();
    return results;
  };

  const events = async (): Promise<ConsoleEventItem[]> => {
    const { results } = await db.prepare("SELECT * FROM events ORDER BY seq DESC LIMIT 30").all<{
      seq: number;
      task_id: string | null;
      lease_id: string | null;
      type: string;
      payload: string;
      created_at: string;
    }>();
    return results.map((r) => ({ ...r, payload: parseJson(r.payload, {}) }));
  };

  const postMessage = async (input: ConsoleMessageCreate): Promise<ConsoleMessage> => {
    const parsed = consoleMessageCreateSchema.parse(input);
    const id = generateId("console");
    const ts = now();
    await db
      .prepare(
        "INSERT INTO console_messages (id, action, ref, text, created_at, picked_at) VALUES (?, ?, ?, ?, ?, NULL)",
      )
      .bind(id, parsed.action, parsed.ref ?? null, parsed.text ?? null, ts)
      .run();
    const row = await db
      .prepare("SELECT * FROM console_messages WHERE id = ?")
      .bind(id)
      .first<ConsoleMessageRow>();
    return consoleMessageOut(row as ConsoleMessageRow);
  };

  const snapshot = async (): Promise<ConsoleSnapshot> => ({
    summary: await summary(),
    agenda: await agenda(),
    tasks: await tasks(),
    leases: await leases(),
    prs: await prs(),
    events: await events(),
  });

  return { summary, agenda, tasks, leases, prs, events, snapshot, postMessage };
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
  return results.map(consoleMessageOut);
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
  return consoleMessageOut(updated as ConsoleMessageRow);
}
