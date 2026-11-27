// tasks と候補選び (6.4, 6.7, 6.8)
import {
  canTaskTransition,
  generateId,
  isTaskStatus,
  satisfiesAll,
  taskCreateSchema,
  taskPatchSchema,
} from "@quartetto/core";
import { Hono } from "hono";
import { now, parseJson } from "../db/helpers.js";
import type { Env } from "../env.js";
import { ApiError, notFound } from "../errors.js";
import { executorActive, poolActive } from "./registry.js";

interface TaskRow {
  id: string;
  project_id: string;
  title: string;
  brief: string;
  requires: string;
  priority: number;
  status: string;
  created_at: string;
  updated_at: string;
}

const taskOut = (r: TaskRow) => ({
  id: r.id,
  project_id: r.project_id,
  title: r.title,
  brief: r.brief,
  requires: parseJson<string[]>(r.requires, []),
  priority: r.priority,
  status: r.status,
  created_at: r.created_at,
  updated_at: r.updated_at,
});

export async function getTask(db: D1Database, id: string): Promise<TaskRow> {
  const row = await db.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).first<TaskRow>();
  if (!row) throw notFound("task");
  return row;
}

export function taskRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.post("/tasks", async (c) => {
    const input = taskCreateSchema.parse(await c.req.json());
    const db = c.env.DB;
    const project = await db
      .prepare("SELECT id FROM projects WHERE id = ?")
      .bind(input.project_id)
      .first();
    if (!project) throw notFound("project");
    const ts = now();
    const id = generateId("task");
    await db
      .prepare(
        "INSERT INTO tasks (id, project_id, title, brief, requires, priority, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?)",
      )
      .bind(
        id,
        input.project_id,
        input.title,
        input.brief ?? "",
        JSON.stringify(input.requires ?? []),
        input.priority ?? 5,
        ts,
        ts,
      )
      .run();
    return c.json(taskOut(await getTask(db, id)), 201);
  });

  app.get("/tasks", async (c) => {
    const url = new URL(c.req.url);
    const status = url.searchParams.get("status");
    const projectId = url.searchParams.get("project_id");
    const conditions: string[] = [];
    const binds: unknown[] = [];
    if (status) {
      conditions.push("status = ?");
      binds.push(status);
    }
    if (projectId) {
      conditions.push("project_id = ?");
      binds.push(projectId);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const { results } = await c.env.DB.prepare(
      `SELECT * FROM tasks ${where} ORDER BY priority ASC, created_at ASC`,
    )
      .bind(...binds)
      .all<TaskRow>();
    return c.json({ items: results.map(taskOut), next_cursor: null });
  });

  app.get("/tasks/:id", async (c) => c.json(taskOut(await getTask(c.env.DB, c.req.param("id")))));

  app.patch("/tasks/:id", async (c) => {
    const db = c.env.DB;
    const task = await getTask(db, c.req.param("id"));
    const input = taskPatchSchema.parse(await c.req.json());
    if (
      input.status &&
      isTaskStatus(task.status) &&
      !canTaskTransition(task.status, input.status)
    ) {
      throw new ApiError(
        "invalid_transition",
        `task cannot move from ${task.status} to ${input.status}`,
      );
    }
    await db
      .prepare(
        "UPDATE tasks SET title = ?, brief = ?, requires = ?, priority = ?, status = ?, updated_at = ? WHERE id = ?",
      )
      .bind(
        input.title ?? task.title,
        input.brief ?? task.brief,
        JSON.stringify(input.requires ?? parseJson<string[]>(task.requires, [])),
        input.priority ?? task.priority,
        input.status ?? task.status,
        now(),
        task.id,
      )
      .run();
    return c.json(taskOut(await getTask(db, task.id)));
  });

  // 候補選び (6.7)
  app.get("/tasks/:id/candidates", async (c) => {
    const db = c.env.DB;
    const task = await getTask(db, c.req.param("id"));
    const requires = parseJson<string[]>(task.requires, []);
    const { results } = await db
      .prepare("SELECT * FROM executors WHERE enabled = 1 ORDER BY id")
      .all<{
        id: string;
        kind: string;
        name: string;
        pool_id: string | null;
        capabilities: string;
        max_concurrency: number;
        config: string;
        enabled: number;
        created_at: string;
        updated_at: string;
      }>();
    const candidates = [];
    for (const ex of results) {
      const capabilities = parseJson<string[]>(ex.capabilities, []);
      if (!satisfiesAll(capabilities, requires)) continue;
      const executor_active = await executorActive(db, ex.id);
      let pool_active = 0;
      let pool_capacity: number | null = null;
      if (ex.pool_id) {
        pool_active = await poolActive(db, ex.pool_id);
        const pool = await db
          .prepare("SELECT capacity FROM pools WHERE id = ?")
          .bind(ex.pool_id)
          .first<{ capacity: number }>();
        pool_capacity = pool?.capacity ?? null;
      }
      const executorFree = executor_active < ex.max_concurrency;
      const poolFree = pool_capacity === null || pool_active < pool_capacity;
      candidates.push({
        executor_id: ex.id,
        kind: ex.kind,
        name: ex.name,
        pool_id: ex.pool_id,
        capabilities,
        free: executorFree && poolFree,
        executor_active,
        executor_max: ex.max_concurrency,
        pool_active,
        pool_capacity,
      });
    }
    // M-03: (1) 両方に空きがあるもの (2) SLOT の使用数が少ないもの (3) id 昇順
    candidates.sort((a, b) => {
      if (a.free !== b.free) return a.free ? -1 : 1;
      const usageDiff = a.executor_active + a.pool_active - (b.executor_active + b.pool_active);
      if (usageDiff !== 0) return usageDiff;
      return a.executor_id < b.executor_id ? -1 : 1;
    });
    return c.json({ task_id: task.id, candidates });
  });

  return app;
}
