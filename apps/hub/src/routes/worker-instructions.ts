import { Hono } from "hono";
import type { AuthPrincipal } from "../auth.js";
import { consoleInboxClient, notifyConsoleView } from "../console-inbox.js";
import type { Env, HubVariables } from "../env.js";
import { ApiError } from "../errors.js";
import { scheduleMcpLifecycle } from "../mcp-lifecycle.js";
import { authorizedRunners, runnerKeyMatches } from "../runner-hosts.js";
import {
  claimBody,
  claimInstruction,
  enqueueInstruction,
  instructionBody,
  instructionsFor,
  pendingReceiptIds,
  recordDelivery,
  resultBody,
  sealBody,
  sealInstructions,
} from "../worker-instructions.js";

async function authorizeReceiver(
  env: Env,
  principal: AuthPrincipal,
  leaseId: string,
  body: { task_id: string; runner_request_id?: string },
) {
  const row =
    await env.DB.prepare(`SELECT s.host_id,s.request_id,s.status FROM leases l LEFT JOIN worker_starts s ON s.lease_id=l.id
    WHERE l.id=? AND l.task_id=? AND l.status='active'`)
      .bind(leaseId, body.task_id)
      .first<{ host_id: string | null; request_id: string | null; status: string | null }>();
  if (!row || row.request_id !== (body.runner_request_id ?? null))
    throw new ApiError("stale_base", "担当する実行元と一致しません");
  if (
    row.request_id &&
    (row.status === "queued" ||
      !row.host_id ||
      !(await authorizedRunners(env)).includes(row.host_id) ||
      !(
        principal.kind === "hub_token" ||
        (principal.kind === "relay_token" &&
          principal.host === row.host_id &&
          (await runnerKeyMatches(env, row.host_id, null))) ||
        (principal.kind === "connection_key" &&
          principal.role === "runner" &&
          principal.device === row.host_id)
      ))
  )
    throw new ApiError("forbidden", "担当の Runner だけが操作できます");
  if (!row.request_id && principal.kind === "connection_key" && principal.role !== "hub")
    throw new ApiError("forbidden", "この作業は Runner に割り当てられていません");
}

export function instructionRoutes() {
  const app = new Hono<{ Bindings: Env; Variables: HubVariables }>();
  app.get("/leases/:id/instructions", async (c) =>
    c.json({ items: await instructionsFor(c.env.DB, { lease_id: c.req.param("id") }) }),
  );
  app.post("/leases/:id/instructions", async (c) => {
    const input = instructionBody.parse(await c.req.json().catch(() => null));
    const item = await enqueueInstruction(c.env.DB, { ...input, lease_id: c.req.param("id") });
    if (item.state === "queued" && c.env.CONSOLE_INBOX)
      await consoleInboxClient(c.env)
        .notify()
        .catch(() => undefined);
    return c.json(item);
  });
  app.post("/leases/:id/instructions/claim", async (c) => {
    const input = claimBody.parse(await c.req.json().catch(() => null));
    const lease = c.req.param("id");
    await authorizeReceiver(c.env, c.get("principal"), lease, input);
    const observe = c.req.query("receipts");
    const item = observe === "only" ? null : await claimInstruction(c.env.DB, lease, input);
    if (item) await notifyConsoleView(c.env);
    // 配送 ID は所有者にだけ渡す。送信済みの本文を再度起動元に渡さない。
    if (observe === "1" || observe === "only")
      return c.json({
        item,
        receipts: item ? [] : await pendingReceiptIds(c.env.DB, lease, input.task_id),
      });
    return c.json({ item });
  });
  app.post("/leases/:id/instructions/result", async (c) => {
    const input = resultBody.parse(await c.req.json().catch(() => null));
    const lease = c.req.param("id");
    await authorizeReceiver(c.env, c.get("principal"), lease, input);
    const item = await recordDelivery(c.env.DB, lease, input);
    if (item.state !== "sending") await scheduleMcpLifecycle(c.env, item.task_id, item.updated_at);
    await notifyConsoleView(c.env);
    return c.json(item);
  });
  app.post("/leases/:id/instructions/seal", async (c) => {
    const input = sealBody.parse(await c.req.json().catch(() => null));
    const lease = c.req.param("id");
    await authorizeReceiver(c.env, c.get("principal"), lease, input);
    const sealed = await sealInstructions(c.env.DB, lease, input);
    await notifyConsoleView(c.env);
    return c.json(sealed);
  });
  return app;
}
