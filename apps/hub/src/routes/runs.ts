// runs / events / artifacts / prs (6.5, 6.6, 6.8, 10節)
import {
  artifactPutSchema,
  canRunTransition,
  generateId,
  globalEventCreateSchema,
  isRunStatus,
  runCreateSchema,
  runEventCreateSchema,
  runTransitionSchema,
  usesSlot,
} from "@quartetto/core";
import { Hono } from "hono";
import { addEvent, now, pageParams, pageResult, parseJson, stringifyJson } from "../db/helpers.js";
import type { Env } from "../env.js";
import { ApiError, notFound } from "../errors.js";
import { getTask } from "./tasks.js";

interface RunRow {
  id: string;
  task_id: string;
  executor_id: string;
  status: string;
  status_reason: string | null;
  external_ref: string;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  ended_at: string | null;
}
interface ArtifactRow {
  id: string;
  run_id: string;
  kind: string;
  ref: string;
  state: string | null;
  data: string;
  created_at: string;
  updated_at: string;
}
interface EventRow {
  seq: number;
  run_id: string | null;
  type: string;
  payload: string;
  created_at: string;
}

const runOut = (r: RunRow) => ({
  id: r.id,
  task_id: r.task_id,
  executor_id: r.executor_id,
  status: r.status,
  status_reason: r.status_reason,
  external_ref: parseJson(r.external_ref, {}),
  created_at: r.created_at,
  updated_at: r.updated_at,
  started_at: r.started_at,
  ended_at: r.ended_at,
});
const artifactOut = (r: ArtifactRow) => ({
  id: r.id,
  run_id: r.run_id,
  kind: r.kind,
  ref: r.ref,
  state: r.state,
  data: parseJson(r.data, {}),
  created_at: r.created_at,
  updated_at: r.updated_at,
});
const eventOut = (r: EventRow) => ({
  seq: r.seq,
  run_id: r.run_id,
  type: r.type,
  payload: parseJson(r.payload, {}),
  created_at: r.created_at,
});

export async function getRun(db: D1Database, id: string): Promise<RunRow> {
  const row = await db.prepare("SELECT * FROM runs WHERE id = ?").bind(id).first<RunRow>();
  if (!row) throw notFound("run");
  return row;
}

export const NEEDS_ATTENTION_STATES = ["ci_failing", "changes_requested", "approved"];

export function runRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  // Run 作成 (Q-02: 枠を使わない。必ず queued。T-03 を適用)
  app.post("/runs", async (c) => {
    const input = runCreateSchema.parse(await c.req.json());
    const db = c.env.DB;
    const task = await getTask(db, input.task_id);
    const executor = await db
      .prepare("SELECT id FROM executors WHERE id = ?")
      .bind(input.executor_id)
      .first();
    if (!executor) throw notFound("executor");
    const ts = now();
    const id = generateId("run");
    await db
      .prepare(
        "INSERT INTO runs (id, task_id, executor_id, status, external_ref, created_at, updated_at) VALUES (?, ?, ?, 'queued', ?, ?, ?)",
      )
      .bind(id, input.task_id, input.executor_id, stringifyJson(input.external_ref ?? {}), ts, ts)
      .run();
    if (task.status === "open") {
      await db
        .prepare("UPDATE tasks SET status = 'in_progress', updated_at = ? WHERE id = ?")
        .bind(ts, task.id)
        .run();
    }
    return c.json(runOut(await getRun(db, id)), 201);
  });

  app.get("/runs", async (c) => {
    const url = new URL(c.req.url);
    const conditions: string[] = [];
    const binds: unknown[] = [];
    const status = url.searchParams.get("status");
    if (status) {
      conditions.push("status = ?");
      binds.push(status);
    }
    if (url.searchParams.get("active") === "1") {
      conditions.push("status NOT IN ('done','failed','cancelled')");
    }
    const executorId = url.searchParams.get("executor_id");
    if (executorId) {
      conditions.push("executor_id = ?");
      binds.push(executorId);
    }
    const taskId = url.searchParams.get("task_id");
    if (taskId) {
      conditions.push("task_id = ?");
      binds.push(taskId);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const { results } = await c.env.DB.prepare(`SELECT * FROM runs ${where} ORDER BY created_at`)
      .bind(...binds)
      .all<RunRow>();
    return c.json({ items: results.map(runOut), next_cursor: null });
  });

  app.get("/runs/:id", async (c) => {
    const db = c.env.DB;
    const run = await getRun(db, c.req.param("id"));
    const { results } = await db
      .prepare("SELECT * FROM artifacts WHERE run_id = ? ORDER BY created_at")
      .bind(run.id)
      .all<ArtifactRow>();
    return c.json({ ...runOut(run), artifacts: results.map(artifactOut) });
  });

  // 状態遷移 (6.5, 6.6)
  app.post("/runs/:id/transition", async (c) => {
    const db = c.env.DB;
    const run = await getRun(db, c.req.param("id"));
    const input = runTransitionSchema.parse(await c.req.json());
    const from = run.status;
    if (!isRunStatus(from)) throw new ApiError("internal", `unknown run status ${from}`);
    if (input.from && input.from !== from) {
      throw new ApiError("stale_status", `run is ${from}, not ${input.from}`, {
        from,
        to: input.to,
      });
    }
    if (!canRunTransition(from, input.to)) {
      throw new ApiError("invalid_transition", `run cannot move from ${from} to ${input.to}`, {
        from,
        to: input.to,
      });
    }
    const executor = await db
      .prepare("SELECT max_concurrency, pool_id FROM executors WHERE id = ?")
      .bind(run.executor_id)
      .first<{ max_concurrency: number; pool_id: string | null }>();
    if (!executor) throw notFound("executor");
    let poolCapacity = 0;
    if (executor.pool_id) {
      const pool = await db
        .prepare("SELECT capacity FROM pools WHERE id = ?")
        .bind(executor.pool_id)
        .first<{ capacity: number }>();
      poolCapacity = pool?.capacity ?? 0;
    }
    const mergedRef = {
      ...parseJson<Record<string, unknown>>(run.external_ref, {}),
      ...(input.external_ref_patch ?? {}),
    };
    const ts = now();
    const enteringSlot = usesSlot(input.to) && !usesSlot(from);
    // S-02 / S-03: 読み取った現在の状態を条件にし、SLOT に入る場合は空き判定を同じ UPDATE 文に含める
    const result = await db
      .prepare(
        `UPDATE runs SET
           status = ?,
           updated_at = ?,
           started_at = CASE WHEN ? IN ('starting','running') AND started_at IS NULL THEN ? ELSE started_at END,
           ended_at = CASE WHEN ? IN ('done','failed','cancelled') THEN ? ELSE ended_at END,
           status_reason = COALESCE(?, status_reason),
           external_ref = ?
         WHERE id = ? AND status = ?
           AND (
             ? = 0
             OR (
               (SELECT COUNT(*) FROM runs r WHERE r.executor_id = runs.executor_id AND r.status IN ('starting','running')) < ?
               AND (
                 ? IS NULL
                 OR (SELECT COUNT(*) FROM runs r JOIN executors e ON e.id = r.executor_id
                     WHERE e.pool_id = ? AND r.status IN ('starting','running')) < ?
               )
             )
           )`,
      )
      .bind(
        input.to,
        ts,
        input.to,
        ts,
        input.to,
        ts,
        input.reason ?? null,
        stringifyJson(mergedRef),
        run.id,
        from,
        enteringSlot ? 1 : 0,
        executor.max_concurrency,
        executor.pool_id,
        executor.pool_id,
        poolCapacity,
      )
      .run();
    if (!result.meta.changes) {
      // Q-01: 状態を読み直して原因を返す
      const current = await getRun(db, run.id);
      if (current.status !== from) {
        throw new ApiError("stale_status", `run is ${current.status}, not ${from}`, {
          from,
          to: input.to,
        });
      }
      const executorActive = await db
        .prepare(
          "SELECT COUNT(*) AS n FROM runs WHERE executor_id = ? AND status IN ('starting','running')",
        )
        .bind(run.executor_id)
        .first<{ n: number }>();
      let poolActiveValue = 0;
      if (executor.pool_id) {
        const row = await db
          .prepare(
            "SELECT COUNT(*) AS n FROM runs r JOIN executors e ON e.id = r.executor_id WHERE e.pool_id = ? AND r.status IN ('starting','running')",
          )
          .bind(executor.pool_id)
          .first<{ n: number }>();
        poolActiveValue = row?.n ?? 0;
      }
      throw new ApiError("capacity_exceeded", "no free slot for this transition", {
        executor: { active: executorActive?.n ?? 0, max: executor.max_concurrency },
        pool: { active: poolActiveValue, capacity: poolCapacity, id: executor.pool_id },
      });
    }
    // S-04: 遷移のたびに status イベントを追加する
    await addEvent(db, run.id, "status", { from, to: input.to, reason: input.reason ?? null });
    return c.json(runOut(await getRun(db, run.id)));
  });

  // Run のイベント
  app.post("/runs/:id/events", async (c) => {
    const db = c.env.DB;
    const run = await getRun(db, c.req.param("id"));
    const input = runEventCreateSchema.parse(await c.req.json());
    const seq = await addEvent(db, run.id, input.type, input.payload ?? {});
    return c.json({ seq }, 201);
  });

  app.get("/runs/:id/events", async (c) => {
    const db = c.env.DB;
    const run = await getRun(db, c.req.param("id"));
    const url = new URL(c.req.url);
    const after = Number(url.searchParams.get("after") ?? "0") || 0;
    const { limit } = pageParams(url);
    const { results } = await db
      .prepare("SELECT * FROM events WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?")
      .bind(run.id, after, limit)
      .all<EventRow>();
    return c.json({ items: results.map(eventOut), next_cursor: null });
  });

  // 全体のイベント
  app.post("/events", async (c) => {
    const input = globalEventCreateSchema.parse(await c.req.json());
    const seq = await addEvent(c.env.DB, null, input.type, input.payload ?? {});
    return c.json({ seq }, 201);
  });

  app.get("/events", async (c) => {
    const url = new URL(c.req.url);
    const after = Number(url.searchParams.get("after") ?? "0") || 0;
    const { limit } = pageParams(url);
    const { results } = await c.env.DB.prepare(
      "SELECT * FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?",
    )
      .bind(after, limit)
      .all<EventRow>();
    return c.json({ items: results.map(eventOut), next_cursor: null });
  });

  // Artifact の作成または上書き
  app.put("/runs/:id/artifacts", async (c) => {
    const db = c.env.DB;
    const run = await getRun(db, c.req.param("id"));
    const input = artifactPutSchema.parse(await c.req.json());
    const existing = await db
      .prepare("SELECT * FROM artifacts WHERE run_id = ? AND kind = ? AND ref = ?")
      .bind(run.id, input.kind, input.ref)
      .first<ArtifactRow>();
    const ts = now();
    if (existing) {
      await db
        .prepare("UPDATE artifacts SET state = ?, data = ?, updated_at = ? WHERE id = ?")
        .bind(input.state ?? existing.state, stringifyJson(input.data ?? {}), ts, existing.id)
        .run();
      if ((input.state ?? existing.state) !== existing.state) {
        await addEvent(db, run.id, "artifact", {
          kind: input.kind,
          ref: input.ref,
          from: existing.state,
          to: input.state ?? null,
        });
      }
      const row = await db
        .prepare("SELECT * FROM artifacts WHERE id = ?")
        .bind(existing.id)
        .first<ArtifactRow>();
      return c.json(artifactOut(row as ArtifactRow));
    }
    const id = generateId("artifact");
    await db
      .prepare(
        "INSERT INTO artifacts (id, run_id, kind, ref, state, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        id,
        run.id,
        input.kind,
        input.ref,
        input.state ?? null,
        stringifyJson(input.data ?? {}),
        ts,
        ts,
      )
      .run();
    if (input.state) {
      await addEvent(db, run.id, "artifact", {
        kind: input.kind,
        ref: input.ref,
        from: null,
        to: input.state,
      });
    }
    const row = await db
      .prepare("SELECT * FROM artifacts WHERE id = ?")
      .bind(id)
      .first<ArtifactRow>();
    return c.json(artifactOut(row as ArtifactRow));
  });

  // PR 一覧 (kind=pr の artifact に Run・Task・Project を結合)
  app.get("/prs", async (c) => {
    const url = new URL(c.req.url);
    const state = url.searchParams.get("state");
    const needsAttention = url.searchParams.get("needs_attention") === "1";
    const conditions = ["a.kind = 'pr'"];
    const binds: unknown[] = [];
    if (state) {
      conditions.push("a.state = ?");
      binds.push(state);
    }
    if (needsAttention) {
      conditions.push(`a.state IN (${NEEDS_ATTENTION_STATES.map(() => "?").join(",")})`);
      binds.push(...NEEDS_ATTENTION_STATES);
    }
    const { results } = await c.env.DB.prepare(
      `SELECT a.*, r.task_id, r.executor_id, r.status AS run_status, t.title AS task_title,
              t.project_id, p.repo AS project_repo
       FROM artifacts a
       JOIN runs r ON r.id = a.run_id
       JOIN tasks t ON t.id = r.task_id
       LEFT JOIN projects p ON p.id = t.project_id
       WHERE ${conditions.join(" AND ")}
       ORDER BY a.updated_at DESC`,
    )
      .bind(...binds)
      .all<
        ArtifactRow & {
          task_id: string;
          executor_id: string;
          run_status: string;
          task_title: string;
          project_id: string;
          project_repo: string | null;
        }
      >();
    const items = results.map((r) => ({
      ...artifactOut(r),
      task_id: r.task_id,
      task_title: r.task_title,
      project_id: r.project_id,
      project_repo: r.project_repo,
      executor_id: r.executor_id,
      run_status: r.run_status,
      needs_attention: r.state !== null && NEEDS_ATTENTION_STATES.includes(r.state),
    }));
    return c.json({ items, next_cursor: null });
  });

  return app;
}
