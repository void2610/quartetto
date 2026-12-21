// エージェントと台の登録と取得 (docs/design/agents-hosts.md)
import {
  type AgentKind,
  type HostStart,
  agentConfigProblems,
  agentPutSchema,
  hostConfigProblems,
  hostPutSchema,
  providerConfigProblems,
  providerPutSchema,
  slugSchema,
} from "@quartetto/core";
import { Hono } from "hono";
import { now, parseJson, stringifyJson } from "../db/helpers.js";
import { registerRow } from "../db/registration.js";
import type { Env } from "../env.js";
import { ApiError, notFound } from "../errors.js";

export interface AgentRow {
  is_primary: number;
  id: string;
  kind: string;
  name: string;
  pool_id: string | null;
  needs: string;
  abilities: string;
  max_concurrency: number | null;
  config: string;
  enabled: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface HostRow {
  id: string;
  name: string;
  start: string;
  labels: string;
  labels_reported_at: string | null;
  report?: string | null;
  report_notes?: string | null;
  max_concurrency: number | null;
  one_lease_per_project: number;
  access_policy: string | null;
  config: string;
  enabled: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export const agentOut = (r: AgentRow, active = 0) => ({
  id: r.id,
  kind: r.kind,
  is_primary: r.is_primary === 1,
  name: r.name,
  pool_id: r.pool_id,
  needs: parseJson<string[]>(r.needs, []),
  abilities: parseJson<string[]>(r.abilities, []),
  max_concurrency: r.max_concurrency,
  config: parseJson(r.config, {}),
  enabled: r.enabled === 1,
  sort_order: r.sort_order,
  active,
  created_at: r.created_at,
  updated_at: r.updated_at,
});

export const hostOut = (r: HostRow, active = 0) => ({
  id: r.id,
  name: r.name,
  start: r.start,
  labels: parseJson<string[]>(r.labels, []),
  labels_reported_at: r.labels_reported_at,
  tools: r.report ? parseJson<Record<string, string[]>>(r.report, {}) : null,
  tool_notes: r.report_notes ? parseJson<Record<string, string>>(r.report_notes, {}) : null,
  max_concurrency: r.max_concurrency,
  one_lease_per_project: r.one_lease_per_project === 1,
  access_policy: r.access_policy,
  config: parseJson(r.config, {}),
  enabled: r.enabled === 1,
  sort_order: r.sort_order,
  active,
  created_at: r.created_at,
  updated_at: r.updated_at,
});

export interface ProviderRow {
  id: string;
  name: string;
  pool_id: string | null;
  base_url: string | null;
  auth_env: string;
  api_key_file: string;
  model: string | null;
  max_concurrency: number | null;
  enabled: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export const providerOut = (r: ProviderRow, active = 0) => ({
  id: r.id,
  name: r.name,
  pool_id: r.pool_id,
  base_url: r.base_url,
  auth_env: r.auth_env,
  api_key_file: r.api_key_file,
  model: r.model,
  max_concurrency: r.max_concurrency,
  enabled: r.enabled === 1,
  sort_order: r.sort_order,
  active,
  created_at: r.created_at,
  updated_at: r.updated_at,
});

async function activeCounts(
  db: D1Database,
  column: "agent_id" | "host_id" | "provider_id",
): Promise<Map<string, number>> {
  const { results } = await db
    .prepare(
      `SELECT ${column} AS id, COUNT(*) AS n FROM leases WHERE status = 'active' AND ${column} IS NOT NULL GROUP BY ${column}`,
    )
    .all<{ id: string; n: number }>();
  return new Map(results.map((r) => [r.id, r.n]));
}

function assertSlug(id: string, what: string): void {
  if (!slugSchema.safeParse(id).success)
    throw new ApiError("validation_failed", `invalid ${what} id`);
}

function assertNoProblems(what: string, problems: string[]): void {
  if (problems.length > 0) {
    throw new ApiError("validation_failed", `${what} requires: ${problems.join(", ")}`, {
      missing: problems,
    });
  }
}

export function agentHostRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.get("/agents", async (c) => {
    const db = c.env.DB;
    const { results } = await db
      .prepare("SELECT * FROM dispatch_agents ORDER BY sort_order, id")
      .all<AgentRow>();
    const active = await activeCounts(db, "agent_id");
    return c.json({
      items: results.map((r) => agentOut(r, active.get(r.id) ?? 0)),
      next_cursor: null,
    });
  });

  app.get("/agents/:id", async (c) => {
    const db = c.env.DB;
    const row = await db
      .prepare("SELECT * FROM dispatch_agents WHERE id = ?")
      .bind(c.req.param("id"))
      .first<AgentRow>();
    if (!row) throw notFound("agent");
    const active = await activeCounts(db, "agent_id");
    return c.json(agentOut(row, active.get(row.id) ?? 0));
  });

  app.put("/agents/:id", async (c) => {
    const id = c.req.param("id");
    assertSlug(id, "agent");
    const input = agentPutSchema.parse(await c.req.json());
    assertNoProblems(
      `agent ${input.kind}`,
      agentConfigProblems(input.kind as AgentKind, input.config),
    );
    const db = c.env.DB;
    if (input.pool_id) {
      const pool = await db
        .prepare("SELECT id FROM pools WHERE id = ?")
        .bind(input.pool_id)
        .first();
      if (!pool) throw notFound("pool");
    }
    const ts = now();
    await registerRow(
      db,
      c.req.header("If-None-Match"),
      `INSERT INTO agents (id, kind, name, pool_id, needs, abilities, max_concurrency, config, enabled, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, name = excluded.name,
           pool_id = excluded.pool_id, needs = excluded.needs, abilities = excluded.abilities,
           max_concurrency = excluded.max_concurrency, config = excluded.config,
           enabled = excluded.enabled, sort_order = excluded.sort_order, updated_at = excluded.updated_at`,
      [
        id,
        input.kind,
        input.name,
        input.pool_id,
        JSON.stringify(input.needs),
        JSON.stringify(input.abilities),
        input.max_concurrency,
        stringifyJson(input.config),
        input.enabled ? 1 : 0,
        input.sort_order,
        ts,
        ts,
      ],
    );
    const row = await db
      .prepare("SELECT * FROM dispatch_agents WHERE id = ?")
      .bind(id)
      .first<AgentRow>();
    const active = await activeCounts(db, "agent_id");
    return c.json(agentOut(row as AgentRow, active.get(id) ?? 0));
  });

  // 優先の順だけを変える口 (PUT は行の全体が要る)。Console の「…」は並び全体を
  // Console の RPC で保存するが、こちらは 1 件の sort_order だけを入れ替えるために置く
  app.patch("/agents/:id", async (c) => {
    const id = c.req.param("id");
    const input = (await c.req.json().catch(() => null)) as { sort_order?: unknown } | null;
    if (!input || typeof input.sort_order !== "number" || !Number.isInteger(input.sort_order)) {
      throw new ApiError("validation_failed", "sort_order は整数で指定する", {
        issues: ["sort_order: 整数が要る"],
      });
    }
    const db = c.env.DB;
    const row = await db
      .prepare("SELECT * FROM dispatch_agents WHERE id = ?")
      .bind(id)
      .first<AgentRow>();
    if (!row) throw notFound("agent");
    await db
      .prepare("UPDATE agents SET sort_order = ?, updated_at = ? WHERE id = ?")
      .bind(input.sort_order, now(), id)
      .run();
    const updated = await db
      .prepare("SELECT * FROM dispatch_agents WHERE id = ?")
      .bind(id)
      .first<AgentRow>();
    const active = await activeCounts(db, "agent_id");
    return c.json(agentOut(updated as AgentRow, active.get(id) ?? 0));
  });

  app.get("/hosts", async (c) => {
    const db = c.env.DB;
    const { results } = await db
      .prepare("SELECT * FROM hosts ORDER BY sort_order, id")
      .all<HostRow>();
    const active = await activeCounts(db, "host_id");
    return c.json({
      items: results.map((r) => hostOut(r, active.get(r.id) ?? 0)),
      next_cursor: null,
    });
  });

  app.get("/hosts/:id", async (c) => {
    const db = c.env.DB;
    const row = await db
      .prepare("SELECT * FROM hosts WHERE id = ?")
      .bind(c.req.param("id"))
      .first<HostRow>();
    if (!row) throw notFound("host");
    const active = await activeCounts(db, "host_id");
    return c.json(hostOut(row, active.get(row.id) ?? 0));
  });

  // 台のラベル (OS・入っている物) は台の報告が書くので、ここでは受けず今の値を残す
  app.put("/hosts/:id", async (c) => {
    const id = c.req.param("id");
    assertSlug(id, "host");
    const input = hostPutSchema.parse(await c.req.json());
    assertNoProblems(
      `host ${input.start}`,
      hostConfigProblems(input.start as HostStart, input.config),
    );
    const db = c.env.DB;
    const ts = now();
    await registerRow(
      db,
      c.req.header("If-None-Match"),
      `INSERT INTO hosts (id, name, start, labels, labels_reported_at, max_concurrency, one_lease_per_project, access_policy, config, enabled, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, '[]', NULL, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, start = excluded.start,
           max_concurrency = excluded.max_concurrency, one_lease_per_project = excluded.one_lease_per_project,
           access_policy = excluded.access_policy, config = excluded.config,
           enabled = excluded.enabled, sort_order = excluded.sort_order, updated_at = excluded.updated_at`,
      [
        id,
        input.name,
        input.start,
        input.max_concurrency,
        input.one_lease_per_project ? 1 : 0,
        input.access_policy,
        stringifyJson(input.config),
        input.enabled ? 1 : 0,
        input.sort_order,
        ts,
        ts,
      ],
    );
    const row = await db.prepare("SELECT * FROM hosts WHERE id = ?").bind(id).first<HostRow>();
    const active = await activeCounts(db, "host_id");
    return c.json(hostOut(row as HostRow, active.get(id) ?? 0));
  });

  app.patch("/hosts/:id", async (c) => {
    const id = c.req.param("id");
    const input = (await c.req.json().catch(() => null)) as { sort_order?: unknown } | null;
    if (!input || typeof input.sort_order !== "number" || !Number.isInteger(input.sort_order)) {
      throw new ApiError("validation_failed", "sort_order は整数で指定する", {
        issues: ["sort_order: 整数が要る"],
      });
    }
    const db = c.env.DB;
    const row = await db.prepare("SELECT * FROM hosts WHERE id = ?").bind(id).first<HostRow>();
    if (!row) throw notFound("host");
    await db
      .prepare("UPDATE hosts SET sort_order = ?, updated_at = ? WHERE id = ?")
      .bind(input.sort_order, now(), id)
      .run();
    const updated = await db.prepare("SELECT * FROM hosts WHERE id = ?").bind(id).first<HostRow>();
    const active = await activeCounts(db, "host_id");
    return c.json(hostOut(updated as HostRow, active.get(id) ?? 0));
  });

  // API 提供先 (providers)。Claude API エージェントの下に並び、優先の順に選ばれる
  app.get("/providers", async (c) => {
    const db = c.env.DB;
    const { results } = await db
      .prepare("SELECT * FROM providers ORDER BY sort_order, id")
      .all<ProviderRow>();
    const active = await activeCounts(db, "provider_id");
    return c.json({
      items: results.map((r) => providerOut(r, active.get(r.id) ?? 0)),
      next_cursor: null,
    });
  });

  app.get("/providers/:id", async (c) => {
    const db = c.env.DB;
    const row = await db
      .prepare("SELECT * FROM providers WHERE id = ?")
      .bind(c.req.param("id"))
      .first<ProviderRow>();
    if (!row) throw notFound("provider");
    const active = await activeCounts(db, "provider_id");
    return c.json(providerOut(row, active.get(row.id) ?? 0));
  });

  app.put("/providers/:id", async (c) => {
    const id = c.req.param("id");
    assertSlug(id, "provider");
    const input = providerPutSchema.parse(await c.req.json());
    assertNoProblems("provider", providerConfigProblems(input));
    const db = c.env.DB;
    if (input.pool_id) {
      const pool = await db
        .prepare("SELECT id FROM pools WHERE id = ?")
        .bind(input.pool_id)
        .first();
      if (!pool) throw notFound("pool");
    }
    const ts = now();
    await registerRow(
      db,
      c.req.header("If-None-Match"),
      `INSERT INTO providers (id, name, pool_id, base_url, auth_env, api_key_file, model, max_concurrency, enabled, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, pool_id = excluded.pool_id,
           base_url = excluded.base_url, auth_env = excluded.auth_env,
           api_key_file = excluded.api_key_file, model = excluded.model,
           max_concurrency = excluded.max_concurrency, enabled = excluded.enabled,
           sort_order = excluded.sort_order, updated_at = excluded.updated_at`,
      [
        id,
        input.name,
        input.pool_id,
        input.base_url,
        input.auth_env,
        input.api_key_file,
        input.model,
        input.max_concurrency,
        input.enabled ? 1 : 0,
        input.sort_order,
        ts,
        ts,
      ],
    );
    const row = await db
      .prepare("SELECT * FROM providers WHERE id = ?")
      .bind(id)
      .first<ProviderRow>();
    const active = await activeCounts(db, "provider_id");
    return c.json(providerOut(row as ProviderRow, active.get(id) ?? 0));
  });

  app.patch("/providers/:id", async (c) => {
    const id = c.req.param("id");
    const input = (await c.req.json().catch(() => null)) as { sort_order?: unknown } | null;
    if (!input || typeof input.sort_order !== "number" || !Number.isInteger(input.sort_order)) {
      throw new ApiError("validation_failed", "sort_order は整数で指定する", {
        issues: ["sort_order: 整数が要る"],
      });
    }
    const db = c.env.DB;
    const row = await db
      .prepare("SELECT * FROM providers WHERE id = ?")
      .bind(id)
      .first<ProviderRow>();
    if (!row) throw notFound("provider");
    await db
      .prepare("UPDATE providers SET sort_order = ?, updated_at = ? WHERE id = ?")
      .bind(input.sort_order, now(), id)
      .run();
    const updated = await db
      .prepare("SELECT * FROM providers WHERE id = ?")
      .bind(id)
      .first<ProviderRow>();
    const active = await activeCounts(db, "provider_id");
    return c.json(providerOut(updated as ProviderRow, active.get(id) ?? 0));
  });

  return app;
}
