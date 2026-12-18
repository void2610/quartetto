import { handleDreamingScheduled } from "./dreaming.js";
import { deliverMcpEvents } from "./mcp-events.js";
import { handleScheduled } from "./routes/github.js";
import { admitExternalStarts } from "./routes/starts.js";

export const scheduled = async (
  event: unknown,
  env: never,
  ctx: { waitUntil: (p: Promise<unknown>) => void },
): Promise<void> => {
  const schedule = event as { cron?: string; scheduledTime?: number } | null;
  if (schedule?.cron === "* * * * *") {
    const scheduledAt = schedule.scheduledTime;
    const startedAt = Date.now();
    await deliverMcpEvents(
      env,
      undefined,
      "loop",
      typeof scheduledAt === "number" && Number.isFinite(scheduledAt)
        ? (checkedAt, readyAt) =>
            console.info("mcp_loop_cron_timing", {
              cron_start_ms: startedAt - scheduledAt,
              hub_precheck_ms: checkedAt - startedAt,
              d1_ready_ms: readyAt - checkedAt,
            })
        : undefined,
    );
    return;
  }
  ctx.waitUntil(deliverMcpEvents(env));
  await handleScheduled(event, env as never, ctx);
  ctx.waitUntil(handleDreamingScheduled(env as never));
  // Runner が止まっていても、許可の無い・切れた外部クライアントの依頼は断って理由を残す。
  ctx.waitUntil(admitExternalStarts(env as never, true).catch(() => undefined));
};
