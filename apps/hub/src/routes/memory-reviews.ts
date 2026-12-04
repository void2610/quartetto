// 記憶の見直しの項目と、その答えによる記憶の直し (docs/design/memory-review.md)
import {
  MemoryReviewAnswerError,
  type MemoryReviewKind,
  generateId,
  memoryInstructionSchema,
  memoryReviewAnswerSchema,
  memoryReviewCreateSchema,
  planMemoryReviewAnswer,
} from "@quartetto/core";
import { Hono } from "hono";
import { addEvent, now, parseJson } from "../db/helpers.js";
import type { Env } from "../env.js";
import { ApiError, notFound } from "../errors.js";

interface ReviewRow {
  id: string;
  kind: MemoryReviewKind;
  scope: string;
  title: string;
  why: string;
  memory_ids: string;
  proposal: string | null;
  status: string;
  choice: string | null;
  instruction: string | null;
  selected_ids: string | null;
  agenda_id: string | null;
  created_at: string;
  answered_at: string | null;
  applied_at: string | null;
}

function reviewOut(row: ReviewRow) {
  return {
    ...row,
    memory_ids: parseJson<string[]>(row.memory_ids, []),
    selected_ids: row.selected_ids ? parseJson<string[]>(row.selected_ids, []) : null,
  };
}

async function getReview(db: D1Database, id: string): Promise<ReviewRow> {
  const row = await db
    .prepare("SELECT * FROM memory_reviews WHERE id = ?")
    .bind(id)
    .first<ReviewRow>();
  if (!row) throw notFound(`memory_review ${id} が無い`);
  return row;
}

/** 自由記述の指示を、整理役を立てる Conductor の要対応に出す */
async function addOrganizerFollowup(
  db: D1Database,
  reviewId: string,
  title: string,
  instruction: string,
  ts: string,
): Promise<string> {
  const agendaId = generateId("agenda");
  await db
    .prepare(
      "INSERT INTO agenda (id, kind, content, ref, due_at, status, options, created_at, updated_at) VALUES (?, 'followup', ?, ?, NULL, 'open', '[]', ?, ?)",
    )
    .bind(agendaId, `整理役への指示（${title}）: ${instruction}`, reviewId, ts, ts)
    .run();
  return agendaId;
}

/** 見直しに答える。選択肢で決まる直しはその場で行う (Console の RPC からも呼ぶ) */
export async function answerMemoryReview(db: D1Database, id: string, body: unknown) {
  const review = await getReview(db, id);
  if (review.status !== "open") {
    throw new ApiError("validation_failed", `この見直しは答え済み (${review.status})`);
  }
  const answer = memoryReviewAnswerSchema.parse(body);
  let plan: ReturnType<typeof planMemoryReviewAnswer>;
  try {
    plan = planMemoryReviewAnswer(
      {
        kind: review.kind,
        memory_ids: parseJson<string[]>(review.memory_ids, []),
        proposal: review.proposal,
      },
      answer,
    );
  } catch (err) {
    if (err instanceof MemoryReviewAnswerError) {
      throw new ApiError("validation_failed", err.message);
    }
    throw err;
  }
  const ts = now();
  const statements: D1PreparedStatement[] = [];
  let createdId: string | null = null;
  if (plan.create) {
    const from = await db
      .prepare("SELECT scope, kind FROM memories WHERE id = ?")
      .bind(plan.create.from)
      .first<{ scope: string; kind: string }>();
    if (!from) throw new ApiError("validation_failed", "まとめる元の記憶が無い");
    createdId = generateId("memory");
    statements.push(
      db
        .prepare(
          "INSERT INTO memories (id, scope, kind, content, source, source_kind, status, supersedes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'human', 'active', ?, ?, ?)",
        )
        .bind(
          createdId,
          from.scope,
          from.kind,
          plan.create.content,
          `memory-review:${review.id}`,
          plan.create.supersedes,
          ts,
          ts,
        ),
    );
  }
  for (const id of plan.supersede) {
    statements.push(
      db
        .prepare(
          "UPDATE memories SET status = 'superseded', updated_at = ? WHERE id = ? AND status = 'active'",
        )
        .bind(ts, id),
    );
  }
  for (const id of plan.remove) {
    statements.push(
      db
        .prepare(
          "UPDATE memories SET status = 'deleted', updated_at = ? WHERE id = ? AND status = 'active'",
        )
        .bind(ts, id),
    );
  }
  for (const l of plan.link) {
    statements.push(
      db
        .prepare(
          "UPDATE memories SET supersedes = ?, updated_at = ? WHERE id = ? AND supersedes IS NULL",
        )
        .bind(l.supersedes, ts, l.id),
    );
  }
  const agendaId =
    plan.status === "answered"
      ? await addOrganizerFollowup(db, review.id, review.title, answer.instruction ?? "", ts)
      : null;
  statements.push(
    db
      .prepare(
        "UPDATE memory_reviews SET status = ?, choice = ?, instruction = ?, selected_ids = ?, agenda_id = ?, answered_at = ?, applied_at = ? WHERE id = ?",
      )
      .bind(
        plan.status,
        answer.choice,
        answer.instruction ?? null,
        answer.selected_ids ? JSON.stringify(answer.selected_ids) : null,
        agendaId,
        ts,
        plan.status === "applied" ? ts : null,
        review.id,
      ),
  );
  await db.batch(statements);
  await addEvent(db, {}, "memory_review.answered", {
    id: review.id,
    kind: review.kind,
    choice: answer.choice,
    created: createdId,
  });
  return reviewOut(await getReview(db, review.id));
}

/** 記憶を開いて出した指示を、整理役を待つ見直しの項目にする (Console の RPC からも呼ぶ) */
export async function addMemoryInstruction(db: D1Database, memoryId: string, body: unknown) {
  const memory = await db
    .prepare("SELECT id, scope, content FROM memories WHERE id = ?")
    .bind(memoryId)
    .first<{ id: string; scope: string; content: string }>();
  if (!memory) throw notFound(`memory ${memoryId} が無い`);
  const input = memoryInstructionSchema.parse(body);
  const id = generateId("memoryReview");
  const ts = now();
  const title = `記憶への指示: ${memory.content.slice(0, 40)}`;
  const agendaId = await addOrganizerFollowup(db, id, title, input.text, ts);
  await db
    .prepare(
      "INSERT INTO memory_reviews (id, kind, scope, title, why, memory_ids, status, choice, instruction, agenda_id, created_at, answered_at) VALUES (?, 'instruction', ?, ?, ?, ?, 'answered', 'free', ?, ?, ?, ?)",
    )
    .bind(
      id,
      memory.scope,
      title,
      "人間が記憶を開いて出した指示",
      JSON.stringify([memoryId]),
      input.text,
      agendaId,
      ts,
      ts,
    )
    .run();
  await addEvent(db, {}, "memory_review.instruction", { id, memory_id: memoryId });
  return reviewOut(await getReview(db, id));
}

export function memoryReviewRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.get("/memory-reviews", async (c) => {
    const status = c.req.query("status") ?? "open";
    const rows = await c.env.DB.prepare(
      "SELECT * FROM memory_reviews WHERE status = ? ORDER BY created_at LIMIT 100",
    )
      .bind(status)
      .all<ReviewRow>();
    return c.json({ items: rows.results.map(reviewOut) });
  });

  app.post("/memory-reviews", async (c) => {
    const input = memoryReviewCreateSchema.parse(await c.req.json());
    if (input.kind === "conflict" && input.memory_ids.length !== 2) {
      throw new ApiError("validation_failed", "memory_ids: 食い違いは古い・新しいの順の2件で作る");
    }
    if (input.kind === "stale" && input.memory_ids.length !== 1) {
      throw new ApiError("validation_failed", "memory_ids: 古くなった記憶は1件で作る");
    }
    // まとめる文が無いと、人間が「まとめる」を選んでも直せない
    if (input.kind === "overlap" && !input.proposal) {
      throw new ApiError("validation_failed", "proposal: 重なりにはまとめた文が要る");
    }
    const placeholders = input.memory_ids.map(() => "?").join(", ");
    const found = await c.env.DB.prepare(
      `SELECT id FROM memories WHERE status = 'active' AND id IN (${placeholders})`,
    )
      .bind(...input.memory_ids)
      .all<{ id: string }>();
    if (found.results.length !== new Set(input.memory_ids).size) {
      throw new ApiError("validation_failed", "memory_ids: active な記憶だけを指す");
    }
    const id = generateId("memoryReview");
    const ts = now();
    await c.env.DB.prepare(
      "INSERT INTO memory_reviews (id, kind, scope, title, why, memory_ids, proposal, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)",
    )
      .bind(
        id,
        input.kind,
        input.scope,
        input.title,
        input.why,
        JSON.stringify(input.memory_ids),
        input.proposal ?? null,
        ts,
      )
      .run();
    return c.json(reviewOut(await getReview(c.env.DB, id)), 201);
  });

  app.post("/memory-reviews/:id/answer", async (c) =>
    c.json(await answerMemoryReview(c.env.DB, c.req.param("id"), await c.req.json())),
  );

  app.post("/memory-reviews/:id/applied", async (c) => {
    const db = c.env.DB;
    const review = await getReview(db, c.req.param("id"));
    if (review.status !== "answered") {
      throw new ApiError("validation_failed", `整理役を待つ見直しではない (${review.status})`);
    }
    const ts = now();
    const statements = [
      db
        .prepare("UPDATE memory_reviews SET status = 'applied', applied_at = ? WHERE id = ?")
        .bind(ts, review.id),
    ];
    if (review.agenda_id) {
      statements.push(
        db
          .prepare(
            "UPDATE agenda SET status = 'done', resolved_at = ?, updated_at = ? WHERE id = ? AND status = 'open'",
          )
          .bind(ts, ts, review.agenda_id),
      );
    }
    await db.batch(statements);
    await addEvent(db, {}, "memory_review.applied", { id: review.id });
    return c.json(reviewOut(await getReview(db, review.id)));
  });

  app.post("/memories/:id/instruction", async (c) =>
    c.json(await addMemoryInstruction(c.env.DB, c.req.param("id"), await c.req.json()), 201),
  );

  return app;
}
