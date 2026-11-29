// Conductor 用の Console 伝言の受け口 (CN-07)。認証は app.ts の HUB_TOKEN ミドルウェアが行う。
import { Hono } from "hono";
import { listConsoleMessages, pickConsoleMessage } from "../console-service.js";
import type { Env } from "../env.js";

export function consoleRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.get("/console/messages", async (c) => {
    const pending = new URL(c.req.url).searchParams.get("pending") === "1";
    return c.json({ items: await listConsoleMessages(c.env.DB, pending) });
  });

  app.post("/console/messages/:id/pick", async (c) => {
    return c.json(await pickConsoleMessage(c.env.DB, c.req.param("id")));
  });

  return app;
}
