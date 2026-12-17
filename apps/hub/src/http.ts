import { app } from "./app.js";
import type { Env } from "./env.js";
import { deliverMcpEvents } from "./mcp-events.js";

export function fetchHub(request: Request, env: Env, ctx: ExecutionContext) {
  if (!(env.MCP_EVENTS_CLIENTS || env.MCP_EVENTS_OAUTH) || !env.MCP_EVENTS_ENCRYPTION_KEY)
    return app.fetch(request, env, ctx);
  const requestEnv: Env = {
    ...env,
    scheduleTaskEvent(taskId, occurredAt) {
      ctx.waitUntil(
        deliverMcpEvents(env, fetch, { taskId, occurredAt }).catch((err) => {
          console.error(
            "Immediate MCP event delivery failed",
            err instanceof Error ? err.name : "unknown",
          );
        }),
      );
    },
  };
  return app.fetch(request, requestEnv, ctx);
}
