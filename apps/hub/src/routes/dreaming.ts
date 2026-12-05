// dreaming をその場で回す口と、最新の提案を読む口 (docs/design/memory-review.md 5節)
import { Hono } from "hono";
import { latestDreaming, runDreamingOnDemand } from "../dreaming.js";
import type { Env } from "../env.js";

export function dreamingRoutes() {
  const app = new Hono<{ Bindings: Env }>();
  app.post("/dreaming/run", async (c) => c.json(await runDreamingOnDemand(c.env)));
  app.get("/dreaming/latest", async (c) => c.json({ latest: await latestDreaming(c.env) }));
  return app;
}
