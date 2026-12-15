// projects / pools の登録と取得
import {
  POOL_CREATE_REQUIRED,
  REPO_RE,
  poolPutSchema,
  projectCreateSchema,
  projectPutSchema,
  slugSchema,
} from "@quartetto/core";
import type { UsageFailure } from "@quartetto/core/pure/usage";
import { Hono } from "hono";
import { now, pageParams, pageResult, parseJson, stringifyJson } from "../db/helpers.js";
import { registerRow } from "../db/registration.js";
import type { Env } from "../env.js";
import { ApiError, notFound } from "../errors.js";
import { checkAppInstallation } from "../github-app.js";
import { agentPoolSql } from "../pool-sql.js";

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
  manual_paused_until: string | null;
  usage_paused_until: string | null;
  usage_failed_at: string | null;
  usage_failure: UsageFailure | null;
  description: string;
  usage: string | null;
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
  manual_paused_until: r.manual_paused_until,
  usage_paused_until: r.usage_paused_until,
  usage_failed_at: r.usage_failed_at,
  usage_failure: r.usage_failure,
  description: r.description,
  usage: r.usage ? parseJson(r.usage, null) : null,
  active,
  created_at: r.created_at,
  updated_at: r.updated_at,
});

/** 枠の active な lease の数。枠はエージェントと提供先のどちらにも付きうるので、両方から数える */
async function poolActive(db: D1Database, poolId: string): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(DISTINCT l.id) AS n FROM leases l
       LEFT JOIN agents a ON a.id = l.agent_id
       LEFT JOIN providers pr ON pr.id = l.provider_id
       WHERE l.status = 'active' AND (${agentPoolSql("a")} = ? OR pr.pool_id = ?)`,
    )
    .bind(poolId, poolId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export { poolActive };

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
    await registerRow(
      db,
      c.req.header("If-None-Match"),
      `INSERT INTO projects (id, name, repo, config, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, repo = excluded.repo,
           config = excluded.config, status = excluded.status, updated_at = excluded.updated_at`,
      [id, input.name, input.repo, stringifyJson(input.config), input.status, ts, ts],
    );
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
    if (input.usage_failure && !input.usage_failed_at)
      throw new ApiError("validation_failed", "測定に失敗した時刻が必要です");
    const db = c.env.DB;
    const existing = await db
      .prepare("SELECT * FROM pool_state WHERE id = ?")
      .bind(id)
      .first<PoolRow>();
    // 新しく作る pool は、動きを変える項目をすべて明示させる (補わない)
    if (!existing) {
      const missing = POOL_CREATE_REQUIRED.filter((k) => input[k] === undefined);
      if (missing.length > 0) {
        throw new ApiError("validation_failed", `new pool requires: ${missing.join(", ")}`, {
          missing,
        });
      }
    }
    // 旧 mod は停止と解除を usage と一緒に paused_until に送る。
    const legacy =
      input.usage &&
      input.usage_paused_until === undefined &&
      (input.usage.paused_by_usage ||
        (input.paused_until === null && input.capacity === undefined));
    const automatic = legacy ? input.paused_until : input.usage_paused_until;
    const manual = legacy ? undefined : input.paused_until;
    // 初回測定の失敗通知と契約の登録が重なっても、作成用の初期値で設定を消さない。
    const failureOnly = input.usage_failed_at != null && input.usage === undefined;
    const measured = Number(input.usage_failed_at !== undefined || input.usage !== undefined);
    // 読み取り後に別の更新が入っても、渡されなかった列はその時点の値を保つ。
    const ts = now();
    await registerRow(
      db,
      c.req.header("If-None-Match"),
      `INSERT INTO pools (id, capacity, paused_until, usage_paused_until, description, usage, usage_failed_at, usage_failure, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
        capacity = CASE WHEN ? THEN excluded.capacity ELSE pools.capacity END,
        paused_until = CASE WHEN ? THEN excluded.paused_until ELSE pools.paused_until END,
        usage_paused_until = CASE WHEN ? THEN excluded.usage_paused_until ELSE pools.usage_paused_until END,
        usage_failed_at = CASE WHEN ? THEN excluded.usage_failed_at ELSE pools.usage_failed_at END,
        usage_failure = CASE WHEN ? THEN excluded.usage_failure ELSE pools.usage_failure END,
        description = CASE WHEN ? THEN excluded.description ELSE pools.description END,
        usage = CASE WHEN ? THEN excluded.usage ELSE pools.usage END,
        updated_at = excluded.updated_at`,
      [
        id,
        input.capacity ?? null,
        manual ?? null,
        automatic ?? null,
        input.description ?? "",
        input.usage ? JSON.stringify(input.usage) : null,
        input.usage === undefined ? (input.usage_failed_at ?? null) : null,
        input.usage === undefined ? (input.usage_failure ?? null) : null,
        ts,
        ts,
        Number(!failureOnly && input.capacity !== undefined),
        Number(!failureOnly && manual !== undefined),
        Number(!failureOnly && automatic !== undefined),
        measured,
        measured,
        Number(!failureOnly && input.description !== undefined),
        Number(input.usage !== undefined),
      ],
    );
    const row = await db.prepare("SELECT * FROM pool_state WHERE id = ?").bind(id).first<PoolRow>();
    return c.json(poolOut(row as PoolRow, await poolActive(db, id)));
  });

  app.get("/pools", async (c) => {
    const { results } = await c.env.DB.prepare(
      "SELECT * FROM pool_state ORDER BY id",
    ).all<PoolRow>();
    const items = [];
    for (const row of results) items.push(poolOut(row, await poolActive(c.env.DB, row.id)));
    return c.json({ items, next_cursor: null });
  });

  return app;
}
