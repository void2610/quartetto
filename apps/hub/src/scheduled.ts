import { releaseAbandonedCancels } from "./abandoned-cancel.js";
import { expireHostRestarts } from "./host-restarts.js";
import { deliverMcpEvents } from "./mcp-events.js";
import { handleScheduled } from "./routes/github.js";
import { admitExternalStarts } from "./routes/starts.js";

export const scheduled = async (
  event: unknown,
  env: never,
  ctx: { waitUntil: (p: Promise<unknown>) => void },
): Promise<void> => {
  if ((event as { cron?: string } | null)?.cron === "* * * * *") {
    await deliverMcpEvents(env, undefined, "loop");
    return;
  }
  ctx.waitUntil(deliverMcpEvents(env));
  await handleScheduled(event, env as never, ctx);
  // Runner が止まっていても、許可の無い・切れた外部クライアントの依頼は断って理由を残す。
  ctx.waitUntil(admitExternalStarts(env as never, true).catch(() => undefined));
  ctx.waitUntil(releaseAbandonedCancels(env as never).catch(() => undefined));
  ctx.waitUntil(expireHostRestarts(env as never).catch(() => undefined));
};
