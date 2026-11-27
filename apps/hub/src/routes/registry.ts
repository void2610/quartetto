// projects / pools / executors の登録と取得
import { executorPutSchema, poolPutSchema, projectPutSchema, slugSchema } from "@quartetto/core";
import { Hono } from "hono";
import { now, pageParams, pageResult, parseJson, stringifyJson } from "../db/helpers.js";
import type { Env } from "../env.js";
import { ApiError, notFound } from "../errors.js";

interface ProjectRow {
  id: string;
  name: string;
  repo: string | null;
  config: string;
  created_at: string;
  updated_at: string;
}
interface PoolRow {
  id: string;
  capacity: number;
  description: string;
  created_at: string;
  updated_at: string;
}
interface ExecutorRow {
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
}

const projectOut = (r: ProjectRow) => ({
  id: r.id,
  name: r.name,
  repo: r.repo,
  config: parseJson(r.config, {}),
  created_at: r.created_at,
  updated_at: r.updated_at,
});
const poolOut = (r: PoolRow, active = 0) => ({
  id: r.id,
  capacity: r.capacity,
  description: r.description,
  active,
  created_at: r.created_at,
  updated_at: r.updated_at,
});
const executorOut = (r: ExecutorRow, active = 0) => ({
  id: r.id,
  kind: r.kind,
  name: r.name,
  pool_id: r.pool_id,
  capabilities: parseJson<string[]>(r.capabilities, []),
  max_concurrency: r.max_concurrency,
  config: parseJson(r.config, {}),
  enabled: r.enabled === 1,
  active,
  created_at: r.created_at,
  updated_at: r.updated_at,
});

async function executorActive(db: D1Database, executorId: string): Promise<number> {
  const row = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM runs WHERE executor_id = ? AND status IN ('starting','running')",
    )
    .bind(executorId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function poolActive(db: D1Database, poolId: string): Promise<number> {
  const row = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM runs r JOIN executors e ON e.id = r.executor_id WHERE e.pool_id = ? AND r.status IN ('starting','running')",
    )
    .bind(poolId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export { executorActive, poolActive };

export function registryRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.put("/projects/:id", async (c) => {
    const id = c.req.param("id");
    if (!slugSchema.safeParse(id).success)
      throw new ApiError("validation_failed", "invalid project id");
    const input = projectPutSchema.parse(await c.req.json());
    const db = c.env.DB;
    const ts = now();
    await db
      .prepare(
        `INSERT INTO projects (id, name, repo, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, repo = excluded.repo,
           config = excluded.config, updated_at = excluded.updated_at`,
      )
      .bind(id, input.name, input.repo ?? null, stringifyJson(input.config ?? {}), ts, ts)
      .run();
    const row = await db
      .prepare("SELECT * FROM projects WHERE id = ?")
      .bind(id)
      .first<ProjectRow>();
    return c.json(projectOut(row as ProjectRow));
  });

  app.get("/projects", async (c) => {
    const { limit, offset } = pageParams(new URL(c.req.url));
    const { results } = await c.env.DB.prepare(
      "SELECT * FROM projects ORDER BY id LIMIT ? OFFSET ?",
    )
      .bind(limit, offset)
      .all<ProjectRow>();
    return c.json(pageResult(results.map(projectOut), limit, offset));
  });

  app.get("/projects/:id", async (c) => {
    const row = await c.env.DB.prepare("SELECT * FROM projects WHERE id = ?")
      .bind(c.req.param("id"))
      .first<ProjectRow>();
    if (!row) throw notFound("project");
    return c.json(projectOut(row));
  });

  app.put("/pools/:id", async (c) => {
    const id = c.req.param("id");
    if (!slugSchema.safeParse(id).success)
      throw new ApiError("validation_failed", "invalid pool id");
    const input = poolPutSchema.parse(await c.req.json());
    const db = c.env.DB;
    const ts = now();
    await db
      .prepare(
        `INSERT INTO pools (id, capacity, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET capacity = excluded.capacity,
           description = excluded.description, updated_at = excluded.updated_at`,
      )
      .bind(id, input.capacity, input.description ?? "", ts, ts)
      .run();
    const row = await db.prepare("SELECT * FROM pools WHERE id = ?").bind(id).first<PoolRow>();
    return c.json(poolOut(row as PoolRow, await poolActive(db, id)));
  });

  app.get("/pools", async (c) => {
    const { results } = await c.env.DB.prepare("SELECT * FROM pools ORDER BY id").all<PoolRow>();
    const items = [];
    for (const row of results) items.push(poolOut(row, await poolActive(c.env.DB, row.id)));
    return c.json({ items, next_cursor: null });
  });

  app.put("/executors/:id", async (c) => {
    const id = c.req.param("id");
    if (!slugSchema.safeParse(id).success)
      throw new ApiError("validation_failed", "invalid executor id");
    const input = executorPutSchema.parse(await c.req.json());
    const db = c.env.DB;
    if (input.pool_id) {
      const pool = await db
        .prepare("SELECT id FROM pools WHERE id = ?")
        .bind(input.pool_id)
        .first();
      if (!pool) throw notFound("pool");
    }
    const ts = now();
    await db
      .prepare(
        `INSERT INTO executors (id, kind, name, pool_id, capabilities, max_concurrency, config, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, name = excluded.name,
           pool_id = excluded.pool_id, capabilities = excluded.capabilities,
           max_concurrency = excluded.max_concurrency, config = excluded.config,
           enabled = excluded.enabled, updated_at = excluded.updated_at`,
      )
      .bind(
        id,
        input.kind,
        input.name,
        input.pool_id ?? null,
        JSON.stringify(input.capabilities ?? []),
        input.max_concurrency ?? 1,
        stringifyJson(input.config ?? {}),
        input.enabled === false ? 0 : 1,
        ts,
        ts,
      )
      .run();
    const row = await db
      .prepare("SELECT * FROM executors WHERE id = ?")
      .bind(id)
      .first<ExecutorRow>();
    return c.json(executorOut(row as ExecutorRow, await executorActive(db, id)));
  });

  app.get("/executors", async (c) => {
    const { results } = await c.env.DB.prepare(
      "SELECT * FROM executors ORDER BY id",
    ).all<ExecutorRow>();
    const items = [];
    for (const row of results) items.push(executorOut(row, await executorActive(c.env.DB, row.id)));
    return c.json({ items, next_cursor: null });
  });

  app.get("/executors/:id", async (c) => {
    const row = await c.env.DB.prepare("SELECT * FROM executors WHERE id = ?")
      .bind(c.req.param("id"))
      .first<ExecutorRow>();
    if (!row) throw notFound("executor");
    return c.json(executorOut(row, await executorActive(c.env.DB, row.id)));
  });

  return app;
}
