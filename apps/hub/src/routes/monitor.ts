import { requireBranchPolicy } from "@quartetto/core/pure/worker";
import { Hono } from "hono";

import { z } from "zod";
import { now } from "../db/helpers.js";
import type { Env } from "../env.js";
import { ApiError } from "../errors.js";

const ownerSchema = z.object({ owner: z.string().trim().min(1).max(200) }).strict();
const count = z.number().int().nonnegative();
const platformSchema = z
  .object({
    days: z
      .array(
        z
          .object({
            date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
            requests: count,
            rows_read: count,
            rows_written: count,
          })
          .strict(),
      )
      .max(31),
  })
  .strict();
const TTL_SECONDS = 180;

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
      "UPDATE usage_monitor SET expires_at=unixepoch()+? WHERE owner=? AND expires_at>unixepoch() AND expires_at<=unixepoch()+?",
    )
      .bind(TTL_SECONDS, owner, TTL_SECONDS / 2)
      .run();
    if (!result.meta.changes) {
      // 期限に余裕があるだけなら書かずに済ませる
      const alive = await c.env.DB.prepare(
        "SELECT 1 AS one FROM usage_monitor WHERE owner=? AND expires_at>unixepoch()",
      )
        .bind(owner)
        .first();
      if (!alive) throw new ApiError("stale_base", "利用量の計測権が失効しました");
    }
    return c.json({ ok: true });
  });
  app.post("/monitor/platform", async (c) => {
    const { days } = platformSchema.parse(await c.req.json());
    await c.env.DB.prepare(`
      INSERT INTO platform_usage(singleton,days,measured_at) VALUES(1,?,?)
      ON CONFLICT(singleton) DO UPDATE SET days=excluded.days, measured_at=excluded.measured_at`)
      .bind(JSON.stringify(days), now())
      .run();
    return c.json({ ok: true });
  });
  app.post("/monitor/release", async (c) => {
    const { owner } = ownerSchema.parse(await c.req.json());
    await c.env.DB.prepare("DELETE FROM usage_monitor WHERE owner=?").bind(owner).run();
    return c.json({ ok: true });
  });

  return app;
}
