import { expect, it } from "vitest";
import { sha256Hex } from "../src/auth.js";
import { externalStartId } from "../src/external-clients.js";
import { mcpRpc } from "../src/mcp-events.js";
import { call, env, input, runner } from "./runner-fixture.js";

const token = "a".repeat(43);
const otherToken = "b".repeat(43);
const later = new Date(Date.now() + 60_000).toISOString();

async function rpc(method: string, params: object, key = token) {
  const response = await mcpRpc(
    new Request("https://example.test/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: "test", method, params }),
    }),
    env,
  );
  return response.json<{
    result: { structuredContent: Record<string, unknown> };
    error?: { code: number };
  }>();
}

it("同じ担当の Runner が保留と報告した場合のみ観測を表示し、外部からの決定は受け付けない", async () => {
  const startClient = async (id: string, token: string) => ({
    id,
    token_sha256: await sha256Hex(token),
    projects: ["game"],
    kinds: ["muse"],
    expires_at: later,
  });
  env.EXTERNAL_START_CLIENTS = JSON.stringify([
    await startClient("alice", "c".repeat(43)),
    await startClient("bob", "d".repeat(43)),
  ]);
  env.MCP_ENABLED = "1";
  env.MCP_EVENTS_CLIENTS = JSON.stringify(
    [
      { ...(await startClient("mcp-a", token)), start_client_id: "alice" },
      { ...(await startClient("mcp-b", otherToken)), start_client_id: "bob" },
    ].map(({ kinds: _kinds, ...entry }) => entry),
  );
  const publicRequest = "pending-approval";
  const params = {
    name: "get_worker_start",
    arguments: { project_id: "game", request_id: publicRequest },
  };
  const secretCard = "must-never-leave-runner-status";
  const claimKey = await externalStartId("alice", publicRequest);
  await rpc("tools/call", {
    name: "submit_worker_start",
    arguments: { ...input, project_id: "game", request_id: publicRequest, kind: "muse" },
  });
  await call(`${runner}poll?kinds=muse`, undefined, "relay");
  const claim = await call(`${runner}${claimKey}/claim?kinds=muse`, {}, "hub");
  expect(claim.status).toBe(200);
  const { lease_id, version } = claim.body.start;
  const report = `${runner}${claimKey}/report`;
  const basic = {
    lease_id,
    version,
    status: "held",
    reason: "pending",
    external_ref: {
      task_url: "https://muse.ai/thread/approval-observation",
      muse_control_host: "mac-a",
    },
  };
  const observed = {
    ...basic,
    result: {
      state: "needs_input",
      approval_waiting: true,
      permission_request: secretCard,
      permission_digest: "2".repeat(64),
    },
  };
  expect((await call(report, observed, "other")).status).toBe(403);
  const invalid = await call(report, {
    ...observed,
    result: { ...observed.result, permission_digest: "none" },
  });
  expect(invalid.status).toBe(200);
  expect((await rpc("tools/call", params)).result.structuredContent).not.toHaveProperty(
    "pending_approval",
  );
  expect((await call(report, observed)).status).toBe(409);
  const current = await call(report, { ...observed, version: invalid.body.version });
  expect(current.status).toBe(200);
  const view = await rpc("tools/call", params);
  expect(view.result.structuredContent.pending_approval).toEqual({
    state: "observed",
    observed_at: expect.any(String),
    decision_supported: false,
    decision_blocker: "unverified_observation",
  });
  expect(JSON.stringify(view)).not.toContain(secretCard);
  expect(JSON.stringify(view)).not.toContain(observed.result.permission_digest);
  expect(JSON.stringify(view)).not.toContain(basic.external_ref.task_url);
  expect((await rpc("tools/call", params, otherToken)).error?.code).toBeDefined();
  expect(
    (
      await rpc("tools/call", {
        ...params,
        arguments: { ...params.arguments, approve: true },
      })
    ).error?.code,
  ).toBe(-32602);
  expect((await rpc("tools/call", { ...params, name: "decide_worker_approval" })).error?.code).toBe(
    -32602,
  );
  const textOnly = await call(report, {
    ...observed,
    version: current.body.version,
    result: { ...observed.result, approval_evidence: "text_only" },
  });
  expect(textOnly.status).toBe(200);
  expect((await rpc("tools/call", params)).result.structuredContent.pending_approval).toMatchObject(
    {
      decision_supported: false,
      decision_blocker: "provider_occurrence_and_scope_unavailable",
    },
  );
  const lookalike = await call(report, {
    ...observed,
    version: textOnly.body.version,
    result: {
      ...observed.result,
      approval_evidence: "exact_provider_scope",
      approval_id: "fake-id",
      allowed_scope: "once",
      consent: true,
    },
  });
  expect(lookalike.status).toBe(200);
  expect((await rpc("tools/call", params)).result.structuredContent.pending_approval).toMatchObject(
    {
      decision_supported: false,
      decision_blocker: "unverified_observation",
    },
  );
  expect((await call(`starts/${claimKey}/control`, { lease_id, action: "interrupt" })).status).toBe(
    200,
  );
  expect((await rpc("tools/call", params)).result.structuredContent).not.toHaveProperty(
    "pending_approval",
  );
});
