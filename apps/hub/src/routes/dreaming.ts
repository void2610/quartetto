// dreaming をその場で回す口と、最新の提案を読む口 (docs/design/memory-review.md 5節)
import { Hono } from "hono";
import { latestDreaming, runDreamingOnDemand } from "../dreaming.js";
import type { Env, HubVariables } from "../env.js";
import { ApiError } from "../errors.js";
import { getOrganizerSettings, putOrganizerSettings } from "../organizer-settings.js";
import { readyRunners } from "../runner-hosts.js";

export function dreamingRoutes() {
  const app = new Hono<{ Bindings: Env; Variables: HubVariables }>();
  app.post("/dreaming/run", async (c) => c.json(await runDreamingOnDemand(c.env)));
  app.get("/dreaming/latest", async (c) => c.json({ latest: await latestDreaming(c.env) }));
  app.get("/organizer/settings", async (c) => c.json(await getOrganizerSettings(c.env.DB)));
  app.put("/organizer/settings", async (c) => {
    // 設定の書き込みはプライマリの設定と同じく、台のトークンでは通さない
    if (c.get("principal")?.kind !== "hub_token") {
      throw new ApiError("forbidden", "整理役の設定は HUB_TOKEN でだけ書けます");
    }
    const body = await c.req.json().catch(() => null);
    return c.json(await putOrganizerSettings(c.env.DB, body, await readyRunners(c.env)));
  });
  return app;
}
