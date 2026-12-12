// projects / pools / executors の登録と取得
import {
  POOL_CREATE_REQUIRED,
  REPO_RE,
  agentExecutorConfigProblems,
  executorConfigProblems,
  executorPutSchema,
  poolPutSchema,
  projectCreateSchema,
  projectPutSchema,
  slugSchema,
} from "@quartetto/core";
import { Hono } from "hono";
import { now, pageParams, pageResult, parseJson, stringifyJson } from "../db/helpers.js";
import type { Env } from "../env.js";
import { ApiError, notFound } from "../errors.js";
import { checkAppInstallation } from "../github-app.js";

interface ProjectRow {
  id: string;
  name: string;
  repo: string | null;
  config: string;
  status: string;
  created_at: string;
  updated_at: string;
}
interface PoolRow {
  id: string;
  capacity: number | null;
  paused_until: string | null;
  description: string;
  usage: string | null;
  created_at: string;
  updated_at: string;
}
interface ExecutorRow {
  id: string;
  kind: string;
  name: string;
  pool_id: string | null;
  capabilities: string;
  max_concurrency: number | null;
  config: string;
  enabled: number;
  sort_order: number;
  agent_id: string | null;
  host_id: string | null;
  created_at: string;
  updated_at: string;
}

const projectOut = (r: ProjectRow) => ({
  id: r.id,
  name: r.name,
  repo: r.repo,
  config: parseJson(r.config, {}),
  status: r.status,
  created_at: r.created_at,
  updated_at: r.updated_at,
});
const poolOut = (r: PoolRow, active = 0) => ({
  id: r.id,
  capacity: r.capacity,
  paused_until: r.paused_until,
  description: r.description,
  usage: r.usage ? parseJson(r.usage, null) : null,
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
  sort_order: r.sort_order,
  agent_id: r.agent_id ?? null,
  host_id: r.host_id ?? null,
  active,
  created_at: r.created_at,
  updated_at: r.updated_at,
});

async function executorActive(db: D1Database, executorId: string): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM leases WHERE executor_id = ? AND status = 'active'")
    .bind(executorId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** 枠の active な lease の数。枠はエージェントと提供先のどちらにも付きうるので、両方から数える */
async function poolActive(db: D1Database, poolId: string): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(DISTINCT l.id) AS n FROM leases l
       LEFT JOIN agents a ON a.id = l.agent_id
       LEFT JOIN providers pr ON pr.id = l.provider_id
       WHERE l.status = 'active' AND (a.pool_id = ? OR pr.pool_id = ?)`,
    )
    .bind(poolId, poolId)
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
    // PJ-01: repo の形式と重複を確かめる
    if (input.repo !== null && !REPO_RE.test(input.repo)) {
      throw new ApiError("validation_failed", "repo must be in owner/name form");
    }
    if (input.repo) {
      const dup = await db
        .prepare("SELECT id FROM projects WHERE repo = ? AND id != ?")
        .bind(input.repo, id)
        .first<{ id: string }>();
      if (dup) {
        throw new ApiError("already_exists", "repo is already registered", {
          existing_id: dup.id,
        });
      }
    }
    const ts = now();
    await db
      .prepare(
        `INSERT INTO projects (id, name, repo, config, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, repo = excluded.repo,
           config = excluded.config, status = excluded.status, updated_at = excluded.updated_at`,
      )
      .bind(id, input.name, input.repo, stringifyJson(input.config), input.status, ts, ts)
      .run();
    const row = await db
      .prepare("SELECT * FROM projects WHERE id = ?")
      .bind(id)
      .first<ProjectRow>();
    return c.json(projectOut(row as ProjectRow));
  });

  // PJ-01 / PJ-03: プロジェクトの新規登録。App のインストール確認を通す
  app.post("/projects", async (c) => {
    const input = projectCreateSchema.parse(await c.req.json());
    const db = c.env.DB;
    const dup = await db
      .prepare("SELECT id FROM projects WHERE repo = ?")
      .bind(input.repo)
      .first<{ id: string }>();
    if (dup) {
      throw new ApiError("already_exists", "repo is already registered", {
        existing_id: dup.id,
      });
    }
    const installation = await checkAppInstallation(
      c.env,
      (url, init) => fetch(url, init),
      input.repo,
    );
    if (installation !== "installed") {
      throw new ApiError("app_not_installed", "GitHub App is not installed for this repository", {
        repo: input.repo,
        reason: installation,
      });
    }
    const base =
      (input.repo.split("/")[1] ?? "project").toLowerCase().replace(/[^a-z0-9-]/g, "-") ||
      "project";
    let id = base;
    const clash = await db.prepare("SELECT id FROM projects WHERE id = ?").bind(id).first();
    if (clash) id = `${base}-${crypto.randomUUID().replace(/-/g, "").slice(0, 6)}`;
    const ts = now();
    await db
      .prepare(
        "INSERT INTO projects (id, name, repo, config, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)",
      )
      .bind(id, input.name, input.repo, stringifyJson(input.config), ts, ts)
      .run();
    const row = await db
      .prepare("SELECT * FROM projects WHERE id = ?")
      .bind(id)
      .first<ProjectRow>();
    return c.json(projectOut(row as ProjectRow), 201);
  });

  // PJ-02: プロジェクトのアーカイブ。すでに archived なら 409 project_archived (C-02)
  app.post("/projects/:id/archive", async (c) => {
    const db = c.env.DB;
    const row = await db
      .prepare("SELECT * FROM projects WHERE id = ?")
      .bind(c.req.param("id"))
      .first<ProjectRow>();
    if (!row) throw notFound("project");
    if (row.status === "archived") {
      throw new ApiError("project_archived", "project is already archived");
    }
    await db
      .prepare("UPDATE projects SET status = 'archived', updated_at = ? WHERE id = ?")
      .bind(now(), row.id)
      .run();
    const updated = await db
      .prepare("SELECT * FROM projects WHERE id = ?")
      .bind(row.id)
      .first<ProjectRow>();
    return c.json(projectOut(updated as ProjectRow));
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
    const existing = await db.prepare("SELECT * FROM pools WHERE id = ?").bind(id).first<PoolRow>();
    // 新しく作る pool は、動きを変える項目をすべて明示させる (補わない)
    if (!existing) {
      const missing = POOL_CREATE_REQUIRED.filter((k) => input[k] === undefined);
      if (missing.length > 0) {
        throw new ApiError("validation_failed", `new pool requires: ${missing.join(", ")}`, {
          missing,
        });
      }
    }
    const ts = now();
    await db
      .prepare(
        `INSERT INTO pools (id, capacity, paused_until, description, usage, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET capacity = excluded.capacity,
           paused_until = excluded.paused_until, description = excluded.description,
           usage = excluded.usage, updated_at = excluded.updated_at`,
      )
      .bind(
        id,
        input.capacity !== undefined ? input.capacity : (existing as PoolRow).capacity,
        input.paused_until !== undefined ? input.paused_until : (existing as PoolRow).paused_until,
        input.description !== undefined ? input.description : (existing as PoolRow).description,
        // usage は測った値。作るときに無ければ未計測 (null)
        input.usage !== undefined
          ? input.usage === null
            ? null
            : JSON.stringify(input.usage)
          : (existing?.usage ?? null),
        ts,
        ts,
      )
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
    // kind ごとに動きを変える config の鍵は必須 (EXECUTOR_CONFIG_KEYS)。補わない。エージェントの行のつながりはエージェントと台の行が持つ
    const problems = input.agent_id
      ? agentExecutorConfigProblems(input.config)
      : executorConfigProblems(input.kind, input.config);
    if (problems.length > 0) {
      throw new ApiError(
        "validation_failed",
        `executor ${input.kind} requires: ${problems.join(", ")}`,
        { missing: problems },
      );
    }
    const db = c.env.DB;
    if (input.agent_id) {
      const agent = await db
        .prepare("SELECT id FROM agents WHERE id = ?")
        .bind(input.agent_id)
        .first();
      if (!agent) throw notFound("agent");
    }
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
        `INSERT INTO executors (id, kind, name, pool_id, capabilities, max_concurrency, config, enabled, sort_order, agent_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, name = excluded.name,
           pool_id = excluded.pool_id, capabilities = excluded.capabilities,
           max_concurrency = excluded.max_concurrency, config = excluded.config,
           enabled = excluded.enabled, sort_order = excluded.sort_order,
           agent_id = COALESCE(excluded.agent_id, executors.agent_id), updated_at = excluded.updated_at`,
      )
      .bind(
        id,
        input.kind,
        input.name,
        input.pool_id,
        JSON.stringify(input.capabilities),
        input.max_concurrency,
        stringifyJson(input.config),
        input.enabled ? 1 : 0,
        input.sort_order,
        input.agent_id ?? null,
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
