import { mergeGrantOf } from "@quartetto/core/pure/merge-grant";
import { requireBranchPolicy } from "@quartetto/core/pure/worker";
import { Hono } from "hono";
import {
  acceptMessage,
  acceptSchema,
  acknowledge,
  receiptSchema,
  receiveNotices,
  receiveSchema,
} from "../conductor-inbox.js";
import {
  OWNER_TTL_SECONDS,
  checkpointSchema,
  ownerSchema,
  readCheckpoint,
  saveCheckpoint,
  staleOwner,
} from "../conductor-monitor.js";
import { getConversation } from "../console-conversation.js";
import { consoleInboxClient, notifyConsoleView } from "../console-inbox.js";
import type { Env } from "../env.js";
import { ApiError } from "../errors.js";
import { usageGrant } from "../worker-guard.js";

async function notify(env: Env) {
  if (env.CONSOLE_INBOX)
    await consoleInboxClient(env, "notifications")
      .notify()
      .catch(() => undefined);
}

export function conductorRoutes() {
  const app = new Hono<{ Bindings: Env }>();
  app.get("/conductor/branch-policies", async (c) => {
    const rows = await c.env.DB.prepare(
      "SELECT id,repo,config FROM projects WHERE repo IS NOT NULL",
    ).all<{ id: string; repo: string; config: string }>();
    const policies: Record<string, string> = {};
    for (const row of rows.results)
      policies[row.repo] = requireBranchPolicy(JSON.parse(row.config), row.id).mode;
    return c.json({ policies });
  });
  app.get("/conductor/grants/usage", async (c) => c.json({ until: await usageGrant(c.env.DB) }));
  app.get("/conductor/grants/merge", async (c) =>
    c.json(mergeGrantOf(await getConversation(c.env.DB, 20))),
  );
  app.post("/monitor/claim", async (c) => {
    const { owner } = ownerSchema.parse(await c.req.json());
    return c.json(await readCheckpoint(c.env.DB, owner));
  });
  app.post("/monitor/renew", async (c) => {
    const { owner } = ownerSchema.parse(await c.req.json());
    const result = await c.env.DB.prepare(
      "UPDATE conductor_owners SET expires_at=unixepoch()+? WHERE role='monitor' AND owner=? AND expires_at>unixepoch()",
    )
      .bind(OWNER_TTL_SECONDS, owner)
      .run();
    if (!result.meta.changes) throw staleOwner();
    return c.json({ ok: true });
  });
  app.post("/monitor/release", async (c) => {
    const { owner } = ownerSchema.parse(await c.req.json());
    await c.env.DB.prepare("DELETE FROM conductor_owners WHERE role='monitor' AND owner=?")
      .bind(owner)
      .run();
    return c.json({ ok: true });
  });
  app.post("/monitor/checkpoint", async (c) => {
    const input = checkpointSchema.parse(await c.req.json());
    const result = await saveCheckpoint(c.env.DB, input);
    if (input.notices.length) await notify(c.env);
    return c.json(result);
  });
  app.post("/monitor/messages/:id", async (c) => {
    const input = acceptSchema.parse(await c.req.json());
    const result = await acceptMessage(c.env.DB, c.req.param("id"), input);
    if (result.accepted) await Promise.all([notify(c.env), notifyConsoleView(c.env)]);
    return c.json(result);
  });
  app.get("/conductor/inbox/socket", (c) => {
    if (c.req.header("Upgrade")?.toLowerCase() !== "websocket")
      return c.text("expected websocket", 426);
    if (!c.env.CONSOLE_INBOX) throw new ApiError("internal", "CONSOLE_INBOX is not configured");
    return consoleInboxClient(c.env, "notifications").socket();
  });
  app.post("/conductor/inbox/receive", async (c) => {
    const input = receiveSchema.parse(await c.req.json());
    return c.json(await receiveNotices(c.env.DB, input));
  });
  app.post("/conductor/inbox/ack", async (c) => {
    const input = receiptSchema.parse(await c.req.json());
    const { changed, ...result } = await acknowledge(c.env.DB, input);
    if (changed) await notifyConsoleView(c.env);
    return c.json(result);
  });
  return app;
}
