import { expect, it } from "vitest";
import { sha256Hex } from "../src/auth.js";
import { externalStartId } from "../src/external-clients.js";
import { mcpRpc } from "../src/mcp-events.js";
import { call, env, input, runner } from "./runner-fixture.js";

const owner = "a".repeat(43);
const other = "b".repeat(43);
const rest = "c".repeat(43);
const project_id = "game";
const target = { project_id, request_id: "pinned" };
const submit = "submit_worker_start";
const status = "get_worker_start";
const start = { ...input, ...target, kind: "muse", host_id: "mac-a" };

async function tool(name: string, args: object, token = owner) {
  const response = await mcpRpc(
    new Request("https://example.test/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    env,
  );
  return response.json<{
    result: { structuredContent: Record<string, unknown> };
    error?: { code: number; data?: { code: string } };
  }>();
}

it("ties an MCP request to the exact work host, never another Runner or a hostless Muse", async () => {
  const expires_at = new Date(Date.now() + 600_000).toISOString();
  const common = { projects: [project_id], expires_at };
  env.START_RUNNER_HOST = "mac-a,other";
  env.MCP_ENABLED = "1";
  env.EXTERNAL_START_CLIENTS = JSON.stringify([
    { ...common, id: "client", kinds: ["muse"], token_sha256: await sha256Hex(rest) },
  ]);
  env.MCP_EVENTS_CLIENTS = JSON.stringify(
    await Promise.all(
      [owner, other].map(async (token, i) => ({
        ...common,
        id: `owner-${i}`,
        start_client_id: "client",
        token_sha256: await sha256Hex(token),
      })),
    ),
  );
  expect((await tool(submit, { ...start, host_id: "mac-a.local" })).error?.code).toBe(-32602);
  expect((await tool(submit, { ...start, kind: "codex" })).error?.data?.code).toBe("forbidden");
  expect((await call("external/starts", start, rest)).status).toBe(401);
  expect((await call("starts", start)).status).toBe(404);

  const missing = { ...start, request_id: "missing", host_id: "other" };
  expect((await tool(submit, missing)).result.structuredContent.status).toBe("pending");
  await call(`${runner}poll?kinds=muse`, undefined, "relay");
  expect(
    (await tool(status, { project_id, request_id: missing.request_id })).result.structuredContent,
  ).toMatchObject({
    status: "refused",
    task_id: null,
    host_confirmed: false,
  });

  const key = await externalStartId("client", target.request_id);
  for (let i = 0; i < 2; i++)
    expect((await tool(submit, start)).result.structuredContent.status).toBe("pending");
  expect((await tool(submit, { ...start, host_id: "other" })).error?.data?.code).toBe(
    "already_exists",
  );
  const wrong = "runner/other/";
  const wrongPoll = await call(`${wrong}poll?kinds=muse&queue_page=1`, undefined, "other");
  expect(wrongPoll.status).toBe(200);
  expect(wrongPoll.body.queued).not.toContain(key);
  expect((await call(`${wrong}${key}/claim?kinds=muse`, {}, "other")).body.start).toBeNull();
  expect(
    (await call(`${wrong}claim-batch?kinds=muse`, { keys: [key] }, "other")).body.start,
  ).toBeNull();
  expect((await call(`${runner}poll?kinds=muse`, undefined, "relay")).body.queued).toContain(key);
  expect((await tool(status, target)).result.structuredContent).toMatchObject({
    requested_host_id: "mac-a",
    host_confirmed: false,
    worker_status: "queued",
  });
  const claim = () => call(`${runner}${key}/claim?kinds=muse`, {}, "relay");
  // Muse can still use the Runner without a work host. A pinned job must wait instead.
  await env.DB.prepare("UPDATE hosts SET enabled=0 WHERE id='mac-a'").run();
  expect((await claim()).body.start).toBeNull();
  // 受付の成否と担当が決まらない理由は別。ポーリングのたびに内部情報を開示しない。
  expect((await tool(status, target)).result.structuredContent).toMatchObject({
    status: "accepted",
    reason: null,
    worker_status: "queued",
    wait_reason: "no_candidate",
  });
  const setReason = (reason: string) =>
    env.DB.prepare("UPDATE worker_starts SET reason=? WHERE request_id=?").bind(reason, key).run();
  for (const reason of ["project_busy", "capacity_exceeded", "pool_paused", "usage_exhausted"]) {
    await setReason(reason);
    expect((await tool(status, target)).result.structuredContent.wait_reason).toBe(reason);
  }
  expect((await tool(status, target, other)).error?.data?.code).toBe("not_found");
  await setReason("no_private_candidate");
  const unknown = (await tool(status, target)).result.structuredContent;
  expect(unknown.wait_reason).toBe("other");
  expect(JSON.stringify(unknown)).not.toContain("private");
  await env.DB.prepare("UPDATE hosts SET enabled=1 WHERE id='mac-a'").run();
  const acquired = (await claim()).body.start;
  expect(acquired.status).toBe("starting");
  expect((await tool(status, target)).result.structuredContent).not.toHaveProperty("wait_reason");
  expect((await call(`leases/${acquired.lease_id}`)).body.host_id).toBe("mac-a");
  expect((await tool(status, target)).result.structuredContent).toMatchObject({
    requested_host_id: "mac-a",
    host_confirmed: true,
    worker_status: "starting",
  });
  expect((await tool(status, target, other)).error?.data?.code).toBe("not_found");
  expect(
    (await call(`external/starts/${target.request_id}`, undefined, rest)).body,
  ).not.toHaveProperty("requested_host_id");
});
