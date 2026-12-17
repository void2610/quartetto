import { beforeAll, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { sha256Hex } from "../src/auth.js";
import { externalStartId } from "../src/external-clients.js";
import { call, env, input, runner } from "./runner-fixture.js";

const owner = "a".repeat(43);
const foreign = "b".repeat(43);
const observer = "c".repeat(43);
const rest = "d".repeat(43);
const app = createApp();
const expiry = () => new Date(Date.now() + 3_600_000).toISOString();

beforeAll(async () => {
  env.MCP_ENABLED = "1";
  env.EXTERNAL_START_CLIENTS = JSON.stringify([
    {
      id: "client",
      token_sha256: await sha256Hex(rest),
      projects: ["quartetto", "game"],
      kinds: ["codex"],
      expires_at: expiry(),
    },
  ]);
  env.MCP_EVENTS_CLIENTS = JSON.stringify(
    await Promise.all(
      [
        { token: owner, id: "owner", run_permissions: ["read", "instruct", "control"] },
        { token: foreign, id: "foreign", run_permissions: ["read", "instruct", "control"] },
        { token: observer, id: "observer" },
      ].map(async ({ token, ...entry }) => ({
        ...entry,
        token_sha256: await sha256Hex(token),
        projects: ["quartetto", "game"],
        start_client_id: "client",
        expires_at: expiry(),
      })),
    ),
  );
});

async function rpc(method: string, params: unknown, token = owner) {
  const res = await app.request(
    "/mcp",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    },
    env,
  );
  return res.json() as Promise<{
    result: {
      structuredContent: Record<string, unknown> & {
        lease_id: string;
        version: number;
        task_id: string;
      };
      tools: { name: string }[];
    };
    error?: { code: number; data?: { code: string } };
  }>;
}
const tool = (name: string, args: unknown, token = owner) =>
  rpc("tools/call", { name, arguments: args }, token);
const target = { project_id: "quartetto", request_id: "runner-lifecycle" };

it("advertises only granted operations and does not infer ownership from a shared grant", async () => {
  expect((await rpc("tools/list", {}, owner)).result.tools.map((t) => t.name)).toContain(
    "control_worker_run",
  );
  expect((await rpc("tools/list", {}, observer)).result.tools.map((t) => t.name)).not.toContain(
    "get_worker_run",
  );
  expect((await tool("get_worker_run", target, observer)).error?.data?.code).toBe("forbidden");
  expect(
    (await tool("submit_worker_start", { ...input, ...target, kind: "codex" })).error,
  ).toBeUndefined();
  expect(
    (await tool("submit_worker_start", { ...input, ...target, kind: "codex" }, foreign)).error?.data
      ?.code,
  ).toBe("not_found");
  expect((await tool("get_worker_start", target, foreign)).error?.data?.code).toBe("not_found");
  await call(`${runner}poll`, undefined, "relay");
  const key = await externalStartId("client", target.request_id);
  const claimed = await call(`${runner}${key}/claim`, {}, "relay");
  expect(claimed.body.start.status).toBe("starting");
  const run = (await tool("get_worker_run", target)).result.structuredContent;
  expect(run).toMatchObject({ status: "starting", lease_id: claimed.body.start.lease_id });
  expect((await tool("get_worker_run", target, foreign)).error?.data?.code).toBe("not_found");
  expect((await tool("get_worker_run", { ...target, project_id: "game" })).error?.data?.code).toBe(
    "not_found",
  );
  expect(
    (
      await call(
        `${runner}${key}/report`,
        {
          status: "held",
          lease_id: run.lease_id,
          version: run.version,
          reason: "do not disclose",
          result: {
            state: "needs_input",
            approval_waiting: true,
            permission_digest: "secret-digest",
            questions: ["secret-question"],
            permission_request: "secret-request",
          },
        },
        "relay",
      )
    ).status,
  ).toBe(200);
  const observed = (await tool("get_worker_run", target)).result.structuredContent;
  expect(observed).toMatchObject({
    pending_action: "human_approval",
    result: { state: "needs_input" },
  });
  expect(JSON.stringify(observed)).not.toMatch(/secret|do not disclose|external-|mac-a/);
});

it("queues once, fences control with lease/version, and leaves cleanup to the assigned Runner", async () => {
  const run = (await tool("get_worker_run", target)).result.structuredContent;
  const scope = { ...target, lease_id: run.lease_id, expected_version: run.version };
  const send = { ...scope, instruction_id: "instruction", text: "次の確認を追加" };
  expect((await tool("queue_worker_instruction", send, foreign)).error?.data?.code).toBe(
    "not_found",
  );
  expect(
    (await tool("queue_worker_instruction", { ...send, expected_version: 0 })).error?.data?.code,
  ).toBe("stale_base");
  const first = (await tool("queue_worker_instruction", send)).result.structuredContent;
  expect(first).toMatchObject({ state: "queued", instruction_seq: expect.any(Number) });
  expect((await tool("queue_worker_instruction", send)).result.structuredContent).toEqual(first);
  expect(
    (await tool("queue_worker_instruction", { ...send, text: "different" })).error?.data?.code,
  ).toBe("already_exists");
  const route = `leases/${run.lease_id}/instructions`;
  expect((await call(route)).body.items).toHaveLength(1);
  expect(
    (await tool("control_worker_run", { ...scope, lease_id: "wrong", action: "close" })).error?.data
      ?.code,
  ).toBe("not_found");
  expect(
    (await tool("control_worker_run", { ...scope, action: "set_branch", branch: "feat/example" }))
      .error,
  ).toBeUndefined();
  expect((await tool("control_worker_run", { ...scope, action: "close" })).error?.data?.code).toBe(
    "stale_base",
  );
  const after = (await tool("get_worker_run", target)).result.structuredContent;
  expect(
    (
      await tool("control_worker_run", {
        ...scope,
        expected_version: after.version,
        action: "close",
      })
    ).result.structuredContent.control_pending,
  ).toBe("close");
  expect((await call(`leases/${run.lease_id}`)).body.status).toBe("active");
  const close = (await tool("get_worker_run", target)).result.structuredContent;
  expect(
    (
      await tool("queue_worker_instruction", {
        ...send,
        instruction_id: "late",
        expected_version: close.version,
      })
    ).error?.data?.code,
  ).toBe("stale_base");
  const key = await externalStartId("client", target.request_id);
  expect(
    (
      await tool("control_worker_run", {
        ...scope,
        expected_version: close.version,
        action: "cancel",
      })
    ).error,
  ).toBeUndefined();
  const cancelling = (await tool("get_worker_run", target)).result.structuredContent;
  expect(
    (
      await call(
        `${runner}${key}/report`,
        {
          lease_id: run.lease_id,
          version: cancelling.version,
          status: "failed",
          reason: "cancelled",
        },
        "relay",
      )
    ).status,
  ).toBe(200);
  const terminal = (await tool("get_worker_run", target)).result.structuredContent;
  expect(terminal.status).toBe("failed");
  expect(
    (
      await tool("control_worker_run", {
        ...scope,
        expected_version: terminal.version,
        action: "cancel",
      })
    ).error?.data?.code,
  ).toBe("stale_base");
  expect(
    (
      await tool("queue_worker_instruction", {
        ...send,
        instruction_id: "terminal",
        expected_version: terminal.version,
      })
    ).error?.data?.code,
  ).toBe("stale_base");
});

it("leaves a pre-existing REST submission unowned by lifecycle tools even after a matching retry", async () => {
  const args = { ...target, request_id: "rest-lifecycle" };
  const brief = { ...input, ...args, kind: "codex" };
  expect((await call("external/starts", brief, rest)).body.status).toBe("pending");
  expect((await tool("submit_worker_start", brief)).result.structuredContent.status).toBe(
    "pending",
  );
  await call(`${runner}poll`, undefined, "relay");
  const key = await externalStartId("client", args.request_id);
  expect((await call(`${runner}${key}/claim`, {}, "relay")).body.start.status).toBe("starting");
  expect((await tool("get_worker_start", args)).result.structuredContent.worker_status).toBe(
    "starting",
  );
  expect((await tool("get_worker_run", args)).error?.data?.code).toBe("not_found");
});
