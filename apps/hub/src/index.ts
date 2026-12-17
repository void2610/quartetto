// Worker の入口。workerd は名前付き export をハンドラや Durable Object とみなすため、
// ここでは default (fetch + scheduled ハンドラ) と RelayHub だけを公開する。本体は app.ts。
import { app } from "./app.js";
import { handleDreamingScheduled } from "./dreaming.js";
import type { Env } from "./env.js";

import { deliverMcpEvents } from "./mcp-events.js";
import { handleScheduled } from "./routes/github.js";
import { admitExternalStarts } from "./routes/starts.js";

export { RelayHub } from "./relay.js";
export { ConsoleInbox } from "./console-inbox.js";
export { MediaStore } from "./media-store.js";
export { ConsoleApi } from "./console-api.js";
const scheduled = async (
  event: unknown,
  env: never,
  ctx: { waitUntil: (p: Promise<unknown>) => void },
): Promise<void> => {
  ctx.waitUntil(deliverMcpEvents(env as never));
  await handleScheduled(event, env as never, ctx);
  ctx.waitUntil(handleDreamingScheduled(env as never));
  // Runner が止まっていても、許可の無い・切れた外部クライアントの依頼は断って理由を残す。
  ctx.waitUntil(admitExternalStarts(env as never, true).catch(() => undefined));
};
export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    if (!env.MCP_EVENTS_CLIENTS || !env.MCP_EVENTS_ENCRYPTION_KEY)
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
  },
  scheduled,
};
