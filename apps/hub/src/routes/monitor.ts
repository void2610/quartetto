import { requireBranchPolicy } from "@quartetto/core/pure/worker";
import { Hono } from "hono";

import { z } from "zod";
import type { Env } from "../env.js";
import { ApiError } from "../errors.js";

const ownerSchema = z.object({ owner: z.string().trim().min(1).max(200) }).strict();
const TTL_SECONDS = 90;

export function monitorRoutes() {
  const app = new Hono<{ Bindings: Env }>();

  app.get("/guard/branch-policies", async (c) => {
    const rows = await c.env.DB.prepare(
      "SELECT id,repo,config FROM projects WHERE repo IS NOT NULL",
    ).all<{ id: string; repo: string; config: string }>();
    const policies: Record<string, string> = {};
    for (const row of rows.results)
      policies[row.repo] = requireBranchPolicy(JSON.parse(row.config), row.id).mode;
    return c.json({ policies });
  });

  app.post("/monitor/claim", async (c) => {
    const { owner } = ownerSchema.parse(await c.req.json());
    const result = await c.env.DB.prepare(`
      INSERT INTO usage_monitor(singleton,owner,expires_at) VALUES(1,?,unixepoch()+?)
      ON CONFLICT(singleton) DO UPDATE SET owner=excluded.owner, expires_at=excluded.expires_at
      WHERE usage_monitor.expires_at <= unixepoch() OR usage_monitor.owner=excluded.owner`)
      .bind(owner, TTL_SECONDS)
      .run();
    if (!result.meta.changes) throw new ApiError("stale_base", "利用量は別の Monitor が計測中です");
    return c.json({ ok: true });
  });

  app.post("/monitor/renew", async (c) => {
    const { owner } = ownerSchema.parse(await c.req.json());
    const result = await c.env.DB.prepare(
      "UPDATE usage_monitor SET expires_at=unixepoch()+? WHERE owner=? AND expires_at>unixepoch()",
    )
      .bind(TTL_SECONDS, owner)
      .run();
    if (!result.meta.changes) throw new ApiError("stale_base", "利用量の計測権が失効しました");
    return c.json({ ok: true });
  });
  app.post("/monitor/release", async (c) => {
    const { owner } = ownerSchema.parse(await c.req.json());
    await c.env.DB.prepare("DELETE FROM usage_monitor WHERE owner=?").bind(owner).run();
    return c.json({ ok: true });
  });

  return app;
}
