import { app } from "./app.js";
import type { Env } from "./env.js";
import { createTaskEventScheduler } from "./mcp-events.js";

export function fetchHub(request: Request, env: Env, ctx: ExecutionContext) {
  const scheduleTaskEvent = createTaskEventScheduler(env, ctx);
  return app.fetch(request, scheduleTaskEvent ? { ...env, scheduleTaskEvent } : env, ctx);
}
