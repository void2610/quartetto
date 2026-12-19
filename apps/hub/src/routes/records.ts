// utterances / memories / agenda / journal (6.8, 11節)
import {
  HUMAN_DONE_KIND,
  agendaCreateSchema,
  agendaPatchSchema,
  artifactFileSegment,
  artifactPutSchema,
  eventCreateSchema,
  generateId,
  isServiceOnlyUrl,
  journalPutSchema,
  memoryCreateSchema,
  memoryPatchSchema,
  memorySupersedeSchema,
  normalizeArtifactKind,
  utteranceCreateSchema,
  utterancePatchSchema,
  validateHumanQuestion,
} from "@quartetto/core";
import { WORKER_TEXT_ARTIFACT_EVENT, WORKER_TEXT_ARTIFACT_KIND } from "@quartetto/core/pure/report";
import { Hono } from "hono";
import { type AgendaStaleRef, staleRefsForAgenda } from "../agenda-stale.js";
import { attachmentMetasFor, decodeAttachments, insertAttachments } from "../attachments.js";
import { notifyConsoleView } from "../console-inbox.js";
import { artifactInsert } from "../db/artifact-insert.js";
import { addEvent, now, pageParams, parseJson, stringifyJson } from "../db/helpers.js";
import type { Env, HubVariables } from "../env.js";
import { ApiError, notFound } from "../errors.js";
import { recomputeTaskState, registerHumanDoneArtifact, syncHumanWait } from "../task-state.js";
import { writeWaiting } from "../waiting-write.js";
import { recomputeDeployCandidates } from "./deployments.js";
import { type VerifyJob, verifyStatusOf } from "./github.js";

/** デプロイの記録の data が触れるコミット (記録の sha 自身と includes)。決め直しの候補引きに使う */
function deploymentTouchedShas(data: Record<string, unknown> | undefined): string[] {
  if (!data) return [];
  const shas: string[] = [];
  if (typeof data.sha === "string") shas.push(data.sha);
  if (Array.isArray(data.includes)) {
    for (const v of data.includes) if (typeof v === "string") shas.push(v);
  }
  return shas;
}

/** 空白で区切った語をすべて含むものを探す MATCH 式。`-` 等の記号が FTS5 の構文として読まれないよう各語を引用する */
export function toFtsMatch(q: string): string {
  return q
    .split(/\s+/)
    .filter((word) => word.length > 0)
    .map((word) => `"${word.replaceAll('"', '""')}"`)
    .join(" ");
}

interface UtteranceRow {
  id: string;
  session_id: string;
  text: string;
  classification: string | null;
  classified_at: string | null;
  created_at: string;
  console_message_id: string | null;
}
interface MemoryRow {
  id: string;
  scope: string;
  kind: string;
  content: string;
  source: string;
  source_kind: string;
  utterance_id: string | null;
  quote: string | null;
  status: string;
  supersedes: string | null;
  change_reason: string | null;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
}
interface AgendaRow {
  id: string;
  kind: string;
  content: string;
  ref: string | null;
  due_at: string | null;
  status: string;
  options?: string;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
  resolution?: string | null;
}

const RULE_FIX_COMMIT =
  /^https:\/\/(github\.com\/[^/\s]+\/[^/\s]+\/commit\/[0-9a-f]{7,40}|app\.diversion\.dev\/repo\/[^/\s]+\/commit\/dv\.commit\.\d+)\b/i;
const TASK_ID = /^tsk_[0-9a-f]{16}$/;
const UTTERANCE_ID = /^utt_[0-9a-f]{16}$/;
const REPLY_ID = /^cor_[0-9a-f]{16}$/;
const MUSE_FILE_PREFIX = "https://muse.ai/files/";

/** Console の人間の発言から作った followup は、その発言より後のターンの文の返事を fix に示さないと done にしない */
async function humanFollowupResolution(
  db: D1Database,
  ref: string | null,
  status: string,
  fix: string | undefined,
): Promise<Record<string, string> | null> {
  if (status !== "done" || !ref || !UTTERANCE_ID.test(ref)) return null;
  const said = await db
    .prepare(
      "SELECT m.id, m.created_at FROM utterances u JOIN console_messages m ON m.id = u.console_message_id WHERE u.id = ?",
    )
    .bind(ref)
    .first<{ id: string; created_at: string }>();
  if (!said) return null;
  const reply =
    fix && REPLY_ID.test(fix)
      ? await db
          .prepare("SELECT id, turn_id, created_at FROM console_replies WHERE id = ?")
          .bind(fix)
          .first<{ id: string; turn_id: string | null; created_at: string }>()
      : null;
  if (reply && reply.created_at >= said.created_at) {
    if (reply.turn_id) return { fix: reply.id };
    // 先の一言は、その発言への最初の qt_console_reply。created_at の索引で発言の後だけを読む
    const first = await db
      .prepare(
        "SELECT id FROM console_replies WHERE created_at >= ? AND in_reply_to = ? ORDER BY created_at, id LIMIT 1",
      )
      .bind(said.created_at, said.id)
      .first<{ id: string }>();
    if (first?.id !== reply.id) return { fix: reply.id };
  }
  throw new ApiError(
    "validation_failed",
    `人間の発言 (${said.id}) から作った followup を done にするには、その発言より後に答えを書いた返事の id (cor_…) を fix に要ります。その発言への先の一言 (最初の qt_console_reply) は数えません。Console の会話で答えがあるかを確かめ、無ければ先に答えを書いてください`,
  );
}

/** 人間の訂正は記憶に書くだけでは閉じさせない。done は直しのコミットかタスク、dropped は理由が要る */
async function ruleCandidateResolution(
  db: D1Database,
  status: string,
  fix: string | undefined,
  reason: string | undefined,
): Promise<Record<string, string> | null> {
  if (status === "done") {
    if (fix && RULE_FIX_COMMIT.test(fix)) return { fix };
    if (fix && TASK_ID.test(fix)) {
      const task = await db.prepare("SELECT id FROM tasks WHERE id = ?").bind(fix).first();
      if (task) return { fix };
    }
    throw new ApiError(
      "validation_failed",
      "人間の訂正 (rule_candidate) を done にするには、fix に仕組みの直しのコミットの URL か、直すタスクの id が要ります。記憶に書いただけでは閉じません。仕組みにしないなら dropped と reason で閉じてください",
    );
  }
  if (status === "dropped") {
    if (reason?.trim()) return { reason: reason.trim() };
    throw new ApiError(
      "validation_failed",
      "人間の訂正 (rule_candidate) を dropped にするには、仕組みにしない理由を reason に書いてください",
    );
  }
  return null;
}

/** 記憶を足す (POST /v1/memories。Console の RPC からも呼ぶ) */
export async function createMemory(db: D1Database, body: unknown) {
  const input = memoryCreateSchema.parse(body);
  const id = generateId("memory");
  const ts = now();
  await db
    .prepare(
      `INSERT INTO memories (id, scope, kind, content, source, source_kind, utterance_id, quote, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    )
    .bind(
      id,
      input.scope,
      input.kind,
      input.content,
      input.source,
      input.source_kind,
      input.utterance_id ?? null,
      input.quote ?? null,
      ts,
      ts,
    )
    .run();
  const row = await db.prepare("SELECT * FROM memories WHERE id = ?").bind(id).first<MemoryRow>();
  return memoryOut(row as MemoryRow);
}

/** 記憶の状態を変える (PATCH /v1/memories/:id。Console の RPC からも呼ぶ) */
export async function patchMemory(db: D1Database, id: string, body: unknown) {
  const row = await db.prepare("SELECT * FROM memories WHERE id = ?").bind(id).first<MemoryRow>();
  if (!row) throw notFound("memory");
  const input = memoryPatchSchema.parse(body);
  await db
    .prepare(
      "UPDATE memories SET status = ?, change_reason = COALESCE(?, change_reason), updated_at = ? WHERE id = ?",
    )
    .bind(input.status, input.reason ?? null, now(), row.id)
    .run();
  const updated = await db
    .prepare("SELECT * FROM memories WHERE id = ?")
    .bind(row.id)
    .first<MemoryRow>();
  return memoryOut(updated as MemoryRow);
}

const memoryOut = (r: MemoryRow) => ({
  id: r.id,
  scope: r.scope,
  kind: r.kind,
  content: r.content,
  source: r.source,
  source_kind: r.source_kind,
  utterance_id: r.utterance_id,
  quote: r.quote,
  status: r.status,
  supersedes: r.supersedes,
  change_reason: r.change_reason,
  created_at: r.created_at,
  updated_at: r.updated_at,
  last_used_at: r.last_used_at,
});
export const agendaOut = (
  r: AgendaRow,
  attachments: { id: string; mime: string; size: number }[] = [],
  staleRefs?: AgendaStaleRef[],
) => ({
  id: r.id,
  kind: r.kind,
  content: r.content,
  ref: r.ref,
  due_at: r.due_at,
  status: r.status,
  options: parseJson<string[]>(r.options ?? "[]", []),
  created_at: r.created_at,
  updated_at: r.updated_at,
  resolved_at: r.resolved_at,
  resolution: r.resolution ? parseJson<Record<string, string> | null>(r.resolution, null) : null,
  attachments,
  ...(staleRefs?.length ? { stale_refs: staleRefs } : {}),
});

export const NEEDS_ATTENTION_STATES = ["ci_failing", "changes_requested", "approved"];

interface ArtifactRow {
  id: string;
  task_id: string | null;
  lease_id: string | null;
  kind: string;
  ref: string;
  state: string | null;
  data: string;
  created_at: string;
  updated_at: string;
}
interface JournalRow {
  date: string;
  summary: string;
  refs: string;
  created_at: string;
  updated_at: string;
}

interface EventRow {
  seq: number;
  task_id: string | null;
  lease_id: string | null;
  type: string;
  payload: string;
  created_at: string;
}

const artifactOut = (r: ArtifactRow) => ({
  id: r.id,
  task_id: r.task_id,
  lease_id: r.lease_id,
  kind: r.kind,
  ref: r.ref,
  state: r.state,
  data: r.kind === WORKER_TEXT_ARTIFACT_KIND ? {} : parseJson(r.data, {}),
  created_at: r.created_at,
  updated_at: r.updated_at,
});
const eventOut = (r: EventRow) => ({
  // human_done の ref に使う出来事の id
  id: `evt_${r.seq}`,
  seq: r.seq,
  task_id: r.task_id,
  lease_id: r.lease_id,
  type: r.type,
  payload: parseJson(r.payload, {}),
  created_at: r.created_at,
});

export function recordRoutes() {
  const app = new Hono<{ Bindings: Env; Variables: HubVariables }>();

  // --- utterances ---
  app.post("/utterances", async (c) => {
    const input = utteranceCreateSchema.parse(await c.req.json());
    const db = c.env.DB;
    const id = generateId("utterance");
    const inserted = await db
      .prepare(
        "INSERT OR IGNORE INTO utterances (id, session_id, text, created_at, console_message_id) VALUES (?, ?, ?, ?, ?)",
      )
      .bind(id, input.session_id, input.text, now(), input.console_message_id ?? null)
      .run();
    if (inserted.meta.changes === 0 && input.console_message_id) {
      // 同じ Console の発言は1行だけにし、二度目は分類させないよう duplicate を返す
      const existing = await db
        .prepare("SELECT id FROM utterances WHERE console_message_id = ?")
        .bind(input.console_message_id)
        .first<{ id: string }>();
      if (existing) return c.json({ id: existing.id, duplicate: true }, 200);
    }
    return c.json({ id }, 201);
  });

  app.get("/utterances", async (c) => {
    const url = new URL(c.req.url);
    const classification = url.searchParams.get("classification");
    const unclassified = url.searchParams.get("unclassified") === "1";
    const conditions: string[] = [];
    const binds: unknown[] = [];
    if (classification) {
      conditions.push("classification = ?");
      binds.push(classification);
    }
    if (unclassified) conditions.push("classification IS NULL");
    const since = url.searchParams.get("since");
    if (since) {
      conditions.push("created_at >= ?");
      binds.push(since);
    }
    const where = conditions.length ? ` WHERE ${conditions.join(" AND ")}` : "";
    const { results } = await c.env.DB.prepare(
      `SELECT * FROM utterances${where} ORDER BY created_at DESC LIMIT 500`,
    )
      .bind(...binds)
      .all<UtteranceRow>();
    return c.json({ items: results, next_cursor: null });
  });

  app.patch("/utterances/:id", async (c) => {
    const db = c.env.DB;
    const row = await db
      .prepare("SELECT * FROM utterances WHERE id = ?")
      .bind(c.req.param("id"))
      .first<UtteranceRow>();
    if (!row) throw notFound("utterance");
    const input = utterancePatchSchema.parse(await c.req.json());
    await db
      .prepare("UPDATE utterances SET classification = ?, classified_at = ? WHERE id = ?")
      .bind(input.classification, now(), row.id)
      .run();
    const updated = await db
      .prepare("SELECT * FROM utterances WHERE id = ?")
      .bind(row.id)
      .first<UtteranceRow>();
    return c.json(updated);
  });

  // --- memories ---
  app.post("/memories", async (c) => c.json(await createMemory(c.env.DB, await c.req.json()), 201));

  app.get("/memories", async (c) => {
    const db = c.env.DB;
    const url = new URL(c.req.url);
    const scope = url.searchParams.get("scope");
    const kind = url.searchParams.get("kind");
    const status = url.searchParams.get("status") ?? "active";
    const q = url.searchParams.get("q");
    const idParam = url.searchParams.get("id");
    const conditions: string[] = ["m.status = ?"];
    const binds: unknown[] = [status];
    if (idParam) {
      conditions.push("m.id = ?");
      binds.push(idParam);
    }
    if (scope) {
      conditions.push("m.scope = ?");
      binds.push(scope);
    }
    if (kind) {
      conditions.push("m.kind = ?");
      binds.push(kind);
    }
    let rows: MemoryRow[];
    const match = q ? toFtsMatch(q) : "";
    if (match) {
      const { results } = await db
        .prepare(
          `SELECT m.* FROM memories m JOIN memories_fts f ON f.rowid = m.rowid
           WHERE memories_fts MATCH ? AND ${conditions.join(" AND ")} ORDER BY m.created_at DESC`,
        )
        .bind(match, ...binds)
        .all<MemoryRow>();
      rows = results;
    } else {
      const { results } = await db
        .prepare(
          `SELECT m.* FROM memories m WHERE ${conditions.join(" AND ")} ORDER BY m.created_at DESC`,
        )
        .bind(...binds)
        .all<MemoryRow>();
      rows = results;
    }
    // 返したものの last_used_at を更新する。整理役の読み (touch=false) は使ったことにしない
    if (rows.length && url.searchParams.get("touch") !== "false") {
      const ts = now();
      await db.batch(
        rows.map((r) =>
          db.prepare("UPDATE memories SET last_used_at = ? WHERE id = ?").bind(ts, r.id),
        ),
      );
    }
    return c.json({ items: rows.map(memoryOut), next_cursor: null });
  });

  app.post("/memories/:id/supersede", async (c) => {
    const db = c.env.DB;
    const old = await db
      .prepare("SELECT * FROM memories WHERE id = ?")
      .bind(c.req.param("id"))
      .first<MemoryRow>();
    if (!old) throw notFound("memory");
    const input = memorySupersedeSchema.parse(await c.req.json());
    const id = generateId("memory");
    const ts = now();
    await db.batch([
      db
        .prepare(
          `INSERT INTO memories (id, scope, kind, content, source, source_kind, utterance_id, quote, status, supersedes, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        )
        .bind(
          id,
          input.scope,
          input.kind,
          input.content,
          input.source,
          input.source_kind,
          input.utterance_id ?? null,
          input.quote ?? null,
          old.id,
          ts,
          ts,
        ),
      db
        .prepare(
          "UPDATE memories SET status = 'superseded', change_reason = ?, updated_at = ? WHERE id = ?",
        )
        .bind(input.reason ?? null, ts, old.id),
    ]);
    const row = await db.prepare("SELECT * FROM memories WHERE id = ?").bind(id).first<MemoryRow>();
    return c.json(memoryOut(row as MemoryRow), 201);
  });

  app.patch("/memories/:id", async (c) =>
    c.json(await patchMemory(c.env.DB, c.req.param("id"), await c.req.json())),
  );

  // --- agenda ---
  app.post("/agenda", async (c) => {
    const input = agendaCreateSchema.parse(await c.req.json());
    const questionErrors = validateHumanQuestion(input);
    if (questionErrors.length > 0) {
      throw new ApiError("validation_failed", questionErrors.join("; "), {
        issues: questionErrors,
      });
    }
    const decoded = decodeAttachments(input.attachments);
    const id = generateId("agenda");
    const ts = now();
    // カードの作成とタスクの状態の再計算を1つの writeWaiting に入れ、知らせは最後に1回だけ出す
    // (タスクの状態が変わらなくても、カードが増えたことを Console へ知らせる)
    const metas = await writeWaiting(c.env, async (writeRow) => {
      await writeRow({
        kind: "agenda-insert",
        id,
        agendaKind: input.kind,
        content: input.content,
        ref: input.ref ?? null,
        dueAt: input.due_at ?? null,
        options: JSON.stringify(input.options ?? []),
        createdAt: ts,
        updatedAt: ts,
      });
      const inserted = await insertAttachments(c.env.DB, "agenda", id, decoded, ts);
      await syncHumanWait({ DB: c.env.DB }, input.ref);
      return inserted;
    });
    const row = await c.env.DB.prepare("SELECT * FROM agenda WHERE id = ?")
      .bind(id)
      .first<AgendaRow>();
    return c.json(agendaOut(row as AgendaRow, metas), 201);
  });

  app.get("/agenda", async (c) => {
    const url = new URL(c.req.url);
    const status = url.searchParams.get("status");
    const refsParam = url.searchParams.get("refs");
    const conditions: string[] = [];
    const binds: unknown[] = [];
    if (status) {
      conditions.push("status = ?");
      binds.push(status);
    }
    if (refsParam !== null) {
      // ref の数が D1 の値の数の上限を超えても1文で済むよう、JSON の1値で渡す
      conditions.push("ref IN (SELECT value FROM json_each(?))");
      binds.push(JSON.stringify(refsParam.split(",").filter((r) => r.length > 0)));
    }
    const where = conditions.length ? ` WHERE ${conditions.join(" AND ")}` : "";
    const { results } = await c.env.DB.prepare(
      `SELECT * FROM agenda${where} ORDER BY due_at, created_at`,
    )
      .bind(...binds)
      .all<AgendaRow>();
    const metas = await attachmentMetasFor(
      c.env.DB,
      results.map((r) => r.id),
    );
    const stale = await staleRefsForAgenda(
      c.env.DB,
      results.filter((r) => r.status === "open"),
    );
    return c.json({
      items: results.map((r) => agendaOut(r, metas.get(r.id) ?? [], stale.get(r.id))),
      next_cursor: null,
    });
  });

  app.patch("/agenda/:id", async (c) => {
    const db = c.env.DB;
    const row = await db
      .prepare("SELECT * FROM agenda WHERE id = ?")
      .bind(c.req.param("id"))
      .first<AgendaRow>();
    if (!row) throw notFound("agenda");
    const input = agendaPatchSchema.parse(await c.req.json());
    const resolvedAt = input.status === "done" || input.status === "dropped" ? now() : null;
    const resolution =
      row.kind === "rule_candidate"
        ? await ruleCandidateResolution(db, input.status, input.fix, input.reason)
        : row.kind === "followup"
          ? await humanFollowupResolution(db, row.ref, input.status, input.fix)
          : null;
    // カードの答え・取り消しとタスクの状態の再計算を1つの writeWaiting に入れ、知らせは最後に1回だけ出す
    await writeWaiting(c.env, async (writeRow) => {
      await writeRow({
        kind: "agenda-update",
        id: row.id,
        status: input.status,
        resolvedAt,
        resolution: resolution ? stringifyJson(resolution) : null,
        updatedAt: now(),
      });
      await syncHumanWait({ DB: db }, row.ref);
    });
    const updated = await db
      .prepare("SELECT * FROM agenda WHERE id = ?")
      .bind(row.id)
      .first<AgendaRow>();
    const metas = await attachmentMetasFor(db, [row.id]);
    return c.json(agendaOut(updated as AgendaRow, metas.get(row.id) ?? []));
  });

  // --- journal ---
  app.put("/journal/:date", async (c) => {
    const date = c.req.param("date");
    const input = journalPutSchema.parse(await c.req.json());
    const db = c.env.DB;
    const ts = now();
    const refs = JSON.stringify(input.refs ?? []);
    const select = db
      .prepare("SELECT date, summary, refs, created_at, updated_at FROM journal WHERE date = ?")
      .bind(date);
    const inserted = await db
      .prepare(
        "INSERT INTO journal (date, summary, refs, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(date) DO NOTHING",
      )
      .bind(date, input.summary, refs, ts, ts)
      .run();
    if (inserted.meta.changes === 0) {
      // 読まずに丸ごと置き換えると、その日に先に書いた内容が消えるので、読んだ版にだけ上書きを許す
      const updated =
        input.base_updated_at === undefined
          ? null
          : await db
              .prepare(
                "UPDATE journal SET summary = ?, refs = ?, updated_at = ? WHERE date = ? AND updated_at = ?",
              )
              .bind(input.summary, refs, ts, date, input.base_updated_at)
              .run();
      if (!updated || updated.meta.changes === 0) {
        const current = await select.first<JournalRow>();
        throw new ApiError(
          "stale_base",
          input.base_updated_at === undefined
            ? "その日の journal が既にあります。今の内容を読んで合わせ、base_updated_at を付けて書き直してください"
            : "base_updated_at が今の journal と食い違います。今の内容に合わせて書き直してください",
          {
            summary: current?.summary ?? "",
            refs: parseJson<string[]>(current?.refs ?? "[]", []),
            updated_at: current?.updated_at ?? null,
          },
        );
      }
    }
    const row = await select.first<JournalRow>();
    return c.json({ ...row, refs: parseJson<string[]>(row?.refs ?? "[]", []) });
  });

  app.get("/journal/:date", async (c) => {
    const row = await c.env.DB.prepare(
      "SELECT date, summary, refs, created_at, updated_at FROM journal WHERE date = ?",
    )
      .bind(c.req.param("date"))
      .first<{
        date: string;
        summary: string;
        refs: string;
        created_at: string;
        updated_at: string;
      }>();
    if (!row) throw notFound("journal");
    return c.json({ ...row, refs: parseJson<string[]>(row.refs, []) });
  });

  app.get("/journal", async (c) => {
    const { results } = await c.env.DB.prepare(
      "SELECT date, summary, refs, created_at, updated_at FROM journal ORDER BY date DESC",
    ).all<{
      date: string;
      summary: string;
      refs: string;
      created_at: string;
      updated_at: string;
    }>();
    return c.json({
      items: results.map((r) => ({ ...r, refs: parseJson<string[]>(r.refs, []) })),
      next_cursor: null,
    });
  });

  // --- events (6.8)。task_id / lease_id の両方 NULL は全体のイベント ---
  app.post("/events", async (c) => {
    const input = eventCreateSchema.parse(await c.req.json());
    if (input.type === WORKER_TEXT_ARTIFACT_EVENT)
      throw new ApiError("forbidden", "This event requires a finished Worker report");
    const ref = { taskId: input.task_id ?? null, leaseId: input.lease_id ?? null };
    const payload = input.payload ?? {};
    // 付け替えと前の監視結果の到着が重なるため、担当の照合と書き込みを分けない。
    const seq =
      input.type === "worker.status" && ref.leaseId
        ? await c.env.DB.prepare(
            `INSERT INTO events (task_id,lease_id,type,payload,created_at)
             SELECT task_id,id,?,?,? FROM leases WHERE id=? AND task_id IS ? RETURNING seq`,
          )
            .bind(input.type, stringifyJson(payload), now(), ref.leaseId, ref.taskId)
            .first<number>("seq")
        : await addEvent(c.env.DB, ref, input.type, payload);
    if (!seq) throw new ApiError("stale_base", "Worker の担当タスクが変わっています");
    // Worker が報告して終えたら、lease を閉じる前でもタスクを済み (かレビュー待ち) にする
    if (input.type === "worker.status" && input.task_id) {
      await recomputeTaskState(c.env, input.task_id);
      await notifyConsoleView(c.env);
    }
    return c.json({ seq, id: `evt_${seq}` }, 201);
  });

  app.get("/events", async (c) => {
    const url = new URL(c.req.url);
    const after = Number(url.searchParams.get("after") ?? "0") || 0;
    const { limit } = pageParams(url);
    const conditions = ["seq > ?"];
    const binds: unknown[] = [after];
    const taskId = url.searchParams.get("task_id");
    if (taskId) {
      conditions.push("task_id = ?");
      binds.push(taskId);
    }
    const type = url.searchParams.get("type");
    if (type) {
      conditions.push("type = ?");
      binds.push(type);
    }
    const leaseId = url.searchParams.get("lease_id");
    if (leaseId) {
      conditions.push("lease_id = ?");
      binds.push(leaseId);
    }
    const { results } = await c.env.DB.prepare(
      `SELECT * FROM events WHERE ${conditions.join(" AND ")} ORDER BY seq ASC LIMIT ?`,
    )
      .bind(...binds, limit)
      .all<EventRow>();
    return c.json({ items: results.map(eventOut), next_cursor: null });
  });

  // --- artifacts (6.8)。(kind, ref) で作成または上書き ---
  app.put("/artifacts", async (c) => {
    const db = c.env.DB;
    const parsed = artifactPutSchema.parse(await c.req.json());
    if (parsed.kind === WORKER_TEXT_ARTIFACT_KIND)
      throw new ApiError("forbidden", "This artifact requires a finished Worker report");
    if (isServiceOnlyUrl(parsed.ref)) {
      throw new ApiError(
        "validation_failed",
        `ref: ${parsed.ref} は成果物そのものを指さず、押してもサービスの入口が開くだけです。コミット・文書・ファイルそのものの URL を付けてください`,
        { issues: ["ref: サービスの入口や、コミット以外の Diversion の URL は成果物にしない"] },
      );
    }
    const input = { ...parsed, kind: normalizeArtifactKind(parsed.kind, parsed.ref) };
    // 人の手の作業の済みは、記録の実在とタスクの見分けを確かめてから登録する
    if (input.kind === HUMAN_DONE_KIND) {
      const row = await registerHumanDoneArtifact(c.env, {
        taskId: input.task_id,
        ref: input.ref,
        leaseId: input.lease_id,
        state: input.state,
        data: input.data,
      });
      return c.json(artifactOut(row));
    }
    const existing = await db
      .prepare("SELECT * FROM artifacts WHERE kind = ? AND ref = ?")
      .bind(input.kind, input.ref)
      .first<ArtifactRow>();
    const ts = now();
    if (existing) {
      const nextState = input.state !== undefined ? input.state : existing.state;
      const prevData = parseJson<Record<string, unknown>>(existing.data, {});
      // data は渡した鍵だけを上書きする。一部の鍵だけを渡して、webhook が書いた repo や title を消さないため
      const nextData = input.data !== undefined ? { ...prevData, ...input.data } : prevData;
      const principal = c.get("principal");
      const runner = principal?.kind === "connection_key" && principal.role === "runner";
      const updated = await db
        .prepare(
          `UPDATE artifacts SET state = ?, data = ?, task_id = ?, lease_id = ?, updated_at = ? WHERE id = ?${runner ? " AND (task_id IS NULL OR task_id=?)" : ""}`,
        )
        .bind(
          nextState,
          input.data !== undefined ? stringifyJson(nextData) : existing.data,
          input.task_id !== undefined ? input.task_id : existing.task_id,
          input.lease_id !== undefined ? input.lease_id : existing.lease_id,
          ts,
          existing.id,
          ...(runner ? [input.task_id] : []),
        )
        .run();
      if (runner && !updated.meta.changes)
        throw new ApiError("forbidden", "別のタスクの成果物は変更できません");
      const taskId = input.task_id ?? existing.task_id;
      // PR や http(s) 成果物をタスクに結びつけたことも、状態の判定に使う出来事にする
      const linked = input.task_id != null && input.task_id !== existing.task_id;
      if (
        nextState !== existing.state ||
        (linked && (nextState || /^https?:\/\//.test(input.ref)))
      ) {
        await addEvent(db, { taskId, leaseId: input.lease_id ?? existing.lease_id }, "artifact", {
          kind: input.kind,
          ref: input.ref,
          from: linked ? null : existing.state,
          to: nextState,
        });
        await recomputeTaskState(c.env, taskId);
      } else if (taskId && /^https?:\/\//.test(input.ref)) {
        // 成果物の URL の登録は、完了の関門の数え直しのため状態を決め直す
        await recomputeTaskState(c.env, taskId);
      }
      if (input.kind === "deployment") {
        // デプロイの記録の付け直しでも、面が済んだタスクをその場で待ちから外す
        await recomputeDeployCandidates(c.env, [
          ...deploymentTouchedShas(prevData),
          ...deploymentTouchedShas(nextData),
        ]);
      }
      const row = await db
        .prepare("SELECT * FROM artifacts WHERE id = ?")
        .bind(existing.id)
        .first<ArtifactRow>();
      return c.json(artifactOut(row as ArtifactRow));
    }
    const museFile = input.ref.startsWith(MUSE_FILE_PREFIX) ? artifactFileSegment(input.ref) : null;
    if (input.task_id && museFile) {
      // Muse は報告のたびに同じファイルを別の URL で上げ直すので、同じタスクの同じファイル名は最新だけを残す
      await db
        .prepare(
          "DELETE FROM artifacts WHERE task_id = ? AND kind = ? AND ref <> ? AND substr(ref, 1, ?) = ? AND substr(ref, -?) = ?",
        )
        .bind(
          input.task_id,
          input.kind,
          input.ref,
          MUSE_FILE_PREFIX.length,
          MUSE_FILE_PREFIX,
          museFile.length + 1,
          `/${museFile}`,
        )
        .run();
    }
    const hostPath = (input.data as { host_path?: unknown } | undefined)?.host_path;
    if (
      input.task_id &&
      (input.kind === "video" || input.kind === "image") &&
      typeof hostPath === "string" &&
      hostPath
    ) {
      // Worker は撮り直した録画・画像を同じパスに置くので、同じタスクの同じ元のパスのものは最新だけを残す
      await db
        .prepare(
          "DELETE FROM artifacts WHERE task_id = ? AND kind = ? AND ref <> ? AND json_extract(data, '$.host_path') = ?",
        )
        .bind(input.task_id, input.kind, input.ref, hostPath)
        .run();
    }
    const id = generateId("artifact");
    await artifactInsert(db, {
      id,
      taskId: input.task_id ?? null,
      leaseId: input.lease_id ?? null,
      kind: input.kind,
      ref: input.ref,
      state: input.state ?? null,
      data: stringifyJson(input.data ?? {}),
      at: ts,
    }).run();
    // http(s) 成果物がタスクに付いた時刻も、閉じたときの状態の判定に使う出来事にする
    if (input.state || (input.task_id && /^https?:\/\//.test(input.ref))) {
      await addEvent(
        db,
        { taskId: input.task_id ?? null, leaseId: input.lease_id ?? null },
        "artifact",
        { kind: input.kind, ref: input.ref, from: null, to: input.state ?? null },
      );
      await recomputeTaskState(c.env, input.task_id);
    }
    if (input.kind === "deployment") {
      await recomputeDeployCandidates(
        c.env,
        deploymentTouchedShas(input.data as Record<string, unknown> | undefined),
      );
    }
    const row = await db
      .prepare("SELECT * FROM artifacts WHERE id = ?")
      .bind(id)
      .first<ArtifactRow>();
    return c.json(artifactOut(row as ArtifactRow));
  });

  // --- artifacts 一覧 (conductor-memory 4節)。kind / task_id / ref_prefix で絞れる ---
  app.get("/artifacts", async (c) => {
    const url = new URL(c.req.url);
    const conditions: string[] = [];
    const binds: unknown[] = [];
    const kind = url.searchParams.get("kind");
    if (kind) {
      conditions.push("kind = ?");
      binds.push(kind);
    }
    const taskId = url.searchParams.get("task_id");
    if (taskId) {
      conditions.push("task_id = ?");
      binds.push(taskId);
    }
    // LIKE の型は 50 バイトまでなので、前方一致は substr で比べる
    const refPrefix = url.searchParams.get("ref_prefix");
    if (refPrefix) {
      conditions.push("substr(ref, 1, ?) = ?");
      binds.push(refPrefix.length, refPrefix);
    }
    const limit = Math.min(Number(url.searchParams.get("limit") ?? "50") || 50, 200);
    const where = conditions.length ? ` WHERE ${conditions.join(" AND ")}` : "";
    // order=created は作った順。kind と合わせると artifacts_kind_created で limit の行だけを読む
    const orderBy = url.searchParams.get("order") === "created" ? "created_at" : "updated_at";
    const { results } = await c.env.DB.prepare(
      `SELECT * FROM artifacts${where} ORDER BY ${orderBy} DESC LIMIT ?`,
    )
      .bind(...binds, limit)
      .all<ArtifactRow>();
    return c.json({ items: results.map(artifactOut), next_cursor: null });
  });

  // --- PR 一覧 (6.8)。kind=pr の artifact にタスクとプロジェクトを結合 ---
  app.get("/prs", async (c) => {
    const url = new URL(c.req.url);
    const state = url.searchParams.get("state");
    const needsAttention = url.searchParams.get("needs_attention") === "1";
    const conditions = ["a.kind = 'pr'"];
    const binds: unknown[] = [];
    const ref = url.searchParams.get("ref");
    if (ref) {
      conditions.push("a.ref = ?");
      binds.push(ref);
    }
    if (state) {
      conditions.push("a.state = ?");
      binds.push(state);
    }
    if (needsAttention) {
      conditions.push(`a.state IN (${NEEDS_ATTENTION_STATES.map(() => "?").join(",")})`);
      binds.push(...NEEDS_ATTENTION_STATES);
    }
    const { results } = await c.env.DB.prepare(
      `SELECT a.*, t.title AS task_title,
              COALESCE(json_extract(a.data, '$.project_id'), t.project_id) AS project_id,
              COALESCE(pa.repo, p.repo) AS project_repo
       FROM artifacts a
       LEFT JOIN tasks t ON t.id = a.task_id
       LEFT JOIN projects p ON p.id = t.project_id
       LEFT JOIN projects pa ON pa.id = json_extract(a.data, '$.project_id')
       WHERE ${conditions.join(" AND ")}
       ORDER BY a.updated_at DESC`,
    )
      .bind(...binds)
      .all<
        ArtifactRow & {
          task_title: string | null;
          project_id: string | null;
          project_repo: string | null;
        }
      >();
    const items = results.map((r) => ({
      ...artifactOut(r),
      task_title: r.task_title,
      project_id: r.project_id,
      project_repo: r.project_repo,
      needs_attention: r.state !== null && NEEDS_ATTENTION_STATES.includes(r.state),
    }));
    return c.json({ items, next_cursor: null });
  });

  // --- G-11 の CI verify の結果 (GET /v1/ci/verify?repo=&sha=)。webhook が書いた記録だけを読む ---
  app.get("/ci/verify", async (c) => {
    const url = new URL(c.req.url);
    const repo = url.searchParams.get("repo") ?? "";
    const sha = url.searchParams.get("sha") ?? "";
    if (!repo || !/^[0-9a-f]{7,64}$/.test(sha)) {
      return c.json(
        {
          error: {
            code: "validation_failed",
            message: "repo と sha (16進) が要ります",
            details: {},
          },
        },
        400,
      );
    }
    const row = await c.env.DB.prepare(
      "SELECT * FROM artifacts WHERE kind = 'verify_check' AND ref = ?",
    )
      .bind(`${repo}@${sha}`)
      .first<ArtifactRow>();
    if (!row) return c.json({ repo, sha, status: "unknown", stage: "", tail: "", jobs: [] });
    const data = parseJson<{ jobs?: VerifyJob[]; suite_conclusion?: string | null }>(row.data, {});
    const jobs = Array.isArray(data.jobs) ? data.jobs : [];
    const { status, stage, tail } = verifyStatusOf(jobs, {
      suiteConclusion: data.suite_conclusion,
      repo,
      sha,
    });
    return c.json({ repo, sha, status, stage, tail, jobs, updated_at: row.updated_at });
  });

  return app;
}
