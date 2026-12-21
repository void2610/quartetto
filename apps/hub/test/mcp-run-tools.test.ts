import { beforeAll, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { sha256Hex } from "../src/auth.js";
import { externalStartId } from "../src/external-clients.js";
import { RESTART_TIMEOUT_MS, expireHostRestarts } from "../src/host-restarts.js";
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
  expect((await rpc("initialize", {}, owner)).result).toMatchObject({
    instructions: expect.stringMatching(/submit_worker_start.*get_worker_start.*get_worker_run/),
  });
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
  const listing = await tool("list_worker_starts", { project_id: "quartetto" });
  expect(listing.result.structuredContent).toMatchObject({
    kinds: ["codex"],
    starts: [{ request_id: target.request_id, status: "accepted" }],
    next_cursor: null,
  });
  expect(
    (await tool("list_worker_starts", { project_id: "quartetto" }, foreign)).result
      .structuredContent.starts,
  ).toEqual([]);
  const observed = (await tool("get_worker_run", target)).result.structuredContent;
  expect(observed).toMatchObject({
    pending_action: "human_approval",
    result: { state: "needs_input" },
  });
  expect(JSON.stringify(observed)).not.toMatch(/secret|do not disclose|external-|mac-a/);
  const approval = await tool("get_worker_run", { ...target, include_input_questions: true });
  expect(approval.result.structuredContent).toEqual(observed);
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
  const delivery = { ...target, instruction_id: send.instruction_id };
  expect((await tool("get_worker_instruction", delivery)).result.structuredContent).toEqual(first);
  expect((await tool("get_worker_instruction", delivery, foreign)).error?.data?.code).toBe(
    "not_found",
  );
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
  expect(cancelling).toMatchObject({
    control_pending: "cancel",
    cancellation: { stop_attempt_recorded: false },
  });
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
  expect(terminal).toMatchObject({
    status: "failed",
    control_pending: null,
    cancellation: { stop_attempt_recorded: false },
  });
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

it.each([
  ["attempt", undefined],
  ["ack", true],
  ["malformed", "true"],
] as const)(
  "returns only scoped cancellation evidence, not raw Runner data (%s)",
  async (label, ack) => {
    const args = { ...target, request_id: `stop-evidence-${label}` };
    expect(
      (await tool("submit_worker_start", { ...input, ...args, kind: "codex" })).error,
    ).toBeUndefined();
    await call(`${runner}poll`, undefined, "relay");
    const key = await externalStartId("client", args.request_id);
    expect((await call(`${runner}${key}/claim`, {}, "relay")).body.start.status).toBe("starting");
    const run = (await tool("get_worker_run", args)).result.structuredContent;
    expect(run).not.toHaveProperty("cancellation");
    const control = {
      ...args,
      lease_id: run.lease_id,
      expected_version: run.version,
      action: "cancel",
    };
    expect((await tool("control_worker_run", control)).error).toBeUndefined();
    const pending = (await tool("get_worker_run", args)).result.structuredContent;
    const ref = {
      cancel_requested: true,
      cancel_click_acknowledged: ack,
      private_value: "test-private-runner-ref",
    };
    const terminalReport = {
      lease_id: run.lease_id,
      version: pending.version,
      status: "failed",
      reason: "cancelled",
      external_ref: ref,
    };
    expect((await call(`${runner}${key}/report`, terminalReport, "relay")).status).toBe(200);
    const observed = (await tool("get_worker_run", args)).result.structuredContent;
    expect(observed).toMatchObject({
      status: "failed",
      cancellation: { stop_attempt_recorded: true },
    });
    if (ack === true) expect(observed.cancellation).toHaveProperty("stop_click_acknowledged", true);
    else expect(observed.cancellation).not.toHaveProperty("stop_click_acknowledged");
    expect(JSON.stringify(observed)).not.toContain(ref.private_value);
    expect((await tool("get_worker_run", args, foreign)).error?.data?.code).toBe("not_found");
  },
);

it("shows bounded ordinary input only to the owner with read and instruct and an explicit request", async () => {
  const args = { ...target, request_id: "input-questions" };
  const read = { ...args, include_input_questions: true };
  const tools = (await rpc("tools/list", {})).result.tools;
  expect(tools.find((t) => t.name === "get_worker_run")).toMatchObject({
    inputSchema: { properties: { include_input_questions: { type: "boolean" } } },
  });
  expect(
    (await tool("submit_worker_start", { ...input, ...args, kind: "codex" })).error,
  ).toBeUndefined();
  await call(`${runner}poll`, undefined, "relay");
  const key = await externalStartId("client", args.request_id);
  const claimed = await call(`${runner}${key}/claim`, {}, "relay");
  const { lease_id, version } = claimed.body.start;
  const current = async (params: object = read) =>
    (await tool("get_worker_run", params)).result.structuredContent;
  const result = { state: "needs_input", questions: ["確認先は？", "🍎".repeat(997)] };
  const sent = await call(
    `${runner}${key}/report`,
    { lease_id, version, status: "held", reason: "private reason", result },
    "relay",
  );
  expect(sent.status).toBe(200);
  const held = await current();
  expect(held).toMatchObject({
    pending_action: "input",
    result: {
      input_questions: ["確認先は？", "🍎".repeat(995)],
      questions_source: "untrusted_worker_input",
      questions_truncated: true,
    },
  });
  expect(JSON.stringify(held)).not.toContain("private");
  for (const opts of [
    args,
    { ...read, include_result_summary: false },
    { ...args, include_held_summary: true },
  ])
    expect((await current(opts)).result).not.toHaveProperty("input_questions");
  expect((await tool("get_worker_run", read, foreign)).error?.data?.code).toBe("not_found");
  expect((await tool("get_worker_run", read, observer)).error?.data?.code).toBe("forbidden");
  const clients = env.MCP_EVENTS_CLIENTS;
  try {
    const entries = JSON.parse(clients ?? "[]");
    entries[0].run_permissions = ["read"];
    env.MCP_EVENTS_CLIENTS = JSON.stringify(entries);
    expect((await current(args)).pending_action).toBe("input");
    expect((await tool("get_worker_run", read)).error?.data?.code).toBe("forbidden");
  } finally {
    env.MCP_EVENTS_CLIENTS = clients;
  }
  const patch = async (data: object) =>
    env.DB.prepare("UPDATE worker_starts SET result=? WHERE request_id=?")
      .bind(JSON.stringify({ ...result, ...data }), key)
      .run();
  for (const data of [
    { permission_request: "test" },
    { permission_chat_title: "test" },
    { approval_evidence: "text_only" },
    { approval_waiting: true },
    { permission_digest: "test" },
    { questions: [1] },
    { questions: [] },
    { status: "needs_input" },
    { state: "usage_limited" },
  ]) {
    await patch(data);
    expect((await current()).result).not.toHaveProperty("input_questions");
  }
  const five = ["a", "b", "c", "d", "e"];
  await patch({ questions: [...five, "f"] });
  expect((await current()).result).toMatchObject({
    input_questions: five,
    questions_truncated: true,
  });
  await patch({ questions: five, approval_waiting: false });
  expect((await current()).result).toMatchObject({
    input_questions: five,
    questions_truncated: false,
  });
  const stopped = await call(
    `${runner}${key}/report`,
    { lease_id, version: held.version, status: "failed", reason: "fixture", result },
    "relay",
  );
  expect(stopped.status).toBe(200);
  expect((await current()).result).not.toHaveProperty("input_questions");
});

it("requires an explicit opt-in for owned provisional reports and hides Runner diagnostics", async () => {
  const args = { ...target, request_id: "held-summary" };
  const read = { ...args, include_held_summary: true };
  const tools = (await rpc("tools/list", {})).result.tools;
  expect(tools.find((t) => t.name === "get_worker_run")).toMatchObject({
    inputSchema: { properties: { include_held_summary: { type: "boolean" } } },
  });
  expect(
    (await tool("submit_worker_start", { ...input, ...args, kind: "codex" })).error,
  ).toBeUndefined();
  await call(`${runner}poll`, undefined, "relay");
  const key = await externalStartId("client", args.request_id);
  expect((await call(`${runner}${key}/claim`, {}, "relay")).body.start.status).toBe("starting");
  const current = async (params: object = read) =>
    (await tool("get_worker_run", params)).result.structuredContent;
  const claimed = await current();
  const report = {
    lease_id: claimed.lease_id,
    task_id: claimed.task_id,
    status: "blocked",
    summary: "🍎".repeat(1001),
    questions: ["private question"],
    text_artifact: "private file",
    artifacts: [{ kind: "doc", ref: "private URL" }],
  };
  const send = async (version: number, status: string) =>
    call(
      `${runner}${key}/report`,
      {
        lease_id: claimed.lease_id,
        version,
        status,
        ...(status === "held" ? { reason: "未 push の変更があるため、private path" } : {}),
        result: report,
      },
      "relay",
    );
  expect((await send(claimed.version, "held")).status).toBe(200);
  const held = await current();
  expect(held).toMatchObject({
    status: "held",
    result: {
      report_status: "blocked",
      summary: "🍎".repeat(1000),
      summary_provisional: true,
      summary_source: "untrusted_worker_report",
      summary_truncated: true,
      hold_category: "unpublished_work",
    },
  });
  expect(JSON.stringify(held)).not.toMatch(/private|text_artifact|未 push/);
  for (const opt of [args, { ...read, include_result_summary: false }]) {
    const metadata = await current(opt);
    expect(metadata.result).not.toHaveProperty("summary");
    expect(metadata.result).not.toHaveProperty("hold_category");
  }
  expect((await tool("get_worker_run", read, foreign)).error?.data?.code).toBe("not_found");
  expect((await tool("get_worker_run", read, observer)).error?.data?.code).toBe("forbidden");
  for (const patch of [
    { task_id: "tsk_0000000000000001" },
    { lease_id: "lse_0000000000000001" },
    { status: "needs_input" },
    { state: "needs_input" },
    { approval_waiting: true },
    { permission_request: "private request" },
    { artifacts: 123 },
  ]) {
    await env.DB.prepare("UPDATE worker_starts SET result=? WHERE request_id=?")
      .bind(JSON.stringify({ ...report, ...patch }), key)
      .run();
    expect((await current()).result).not.toHaveProperty("summary");
  }
  await env.DB.prepare("UPDATE worker_starts SET result=?,reason=? WHERE request_id=?")
    .bind(JSON.stringify({ ...report, status: "done" }), "private cause", key)
    .run();
  const done = await current();
  expect(done.result).toMatchObject({
    summary_provisional: true,
    hold_category: "other",
    report_status: "done",
  });
  expect(JSON.stringify(done)).not.toContain("private");
  const close = await tool("control_worker_run", {
    ...args,
    lease_id: held.lease_id,
    expected_version: held.version,
    action: "close",
  });
  expect(close.result.structuredContent).toMatchObject({
    status: "held",
    control_pending: "close",
  });
  expect((await send(close.result.structuredContent.version, "finished")).status).toBe(200);
  const finished = await current();
  expect(finished).toMatchObject({ status: "finished", control_pending: null });
  expect(await current({ ...args, include_result_summary: false })).toMatchObject({
    status: "finished",
    control_pending: null,
  });
  expect(finished.result).toHaveProperty("summary");
  expect(finished.result).not.toHaveProperty("summary_provisional");
});

it("returns the exact finished Worker summary by default only to the owner", async () => {
  const args = { ...target, request_id: "report-summary" };
  const read = args;
  const metadata = { ...args, include_result_summary: false };
  expect(
    (await tool("submit_worker_start", { ...input, ...args, kind: "codex" })).error,
  ).toBeUndefined();
  await call(`${runner}poll`, undefined, "relay");
  const key = await externalStartId("client", args.request_id);
  expect((await call(`${runner}${key}/claim`, {}, "relay")).body.start.status).toBe("starting");
  const claimed = (await tool("get_worker_run", args)).result.structuredContent;
  expect(claimed.result).not.toHaveProperty("summary");

  const summary = `RESULT-SMOKE ${"🍎".repeat(1100)}`;
  const report = {
    lease_id: claimed.lease_id,
    task_id: claimed.task_id,
    status: "done",
    summary,
    questions: ["private question"],
    artifacts: [{ kind: "doc", ref: "/private/report" }],
    pr: "private PR",
    branch: "private branch",
    internal: "private internal",
  };
  expect(
    (
      await call(
        `${runner}${key}/report`,
        {
          lease_id: claimed.lease_id,
          version: claimed.version,
          status: "finished",
          result: report,
        },
        "relay",
      )
    ).status,
  ).toBe(200);
  const normal = (await tool("get_worker_run", metadata)).result.structuredContent;
  expect(normal).toMatchObject({ status: "finished", result: { report_status: "done" } });
  expect(normal.result).not.toHaveProperty("summary");
  const withSummary = (await tool("get_worker_run", read)).result.structuredContent;
  expect(withSummary).toEqual({
    ...normal,
    result: {
      ...(normal.result as object),
      summary: Array.from(summary).slice(0, 1000).join(""),
      summary_source: "untrusted_worker_report",
      summary_truncated: true,
    },
  });
  expect(
    (await tool("get_worker_run", { ...read, include_result_summary: true })).result
      .structuredContent,
  ).toEqual(withSummary);
  expect((await tool("get_worker_run", read, foreign)).error?.data?.code).toBe("not_found");
  expect((await tool("get_worker_run", read, observer)).error?.data?.code).toBe("forbidden");
  expect((await tool("get_worker_run", { ...read, project_id: "game" })).error?.data?.code).toBe(
    "not_found",
  );

  // Even an invalid historical report in an owned worker row cannot expose text.
  await env.DB.prepare("UPDATE worker_starts SET result=? WHERE request_id=?")
    .bind(JSON.stringify({ ...report, task_id: "tsk_0000000000000001" }), key)
    .run();
  expect((await tool("get_worker_run", read)).result.structuredContent).toEqual(normal);
  await env.DB.prepare("UPDATE worker_starts SET result=? WHERE request_id=?")
    .bind(JSON.stringify({ ...report, lease_id: "lse_0000000000000001" }), key)
    .run();
  expect((await tool("get_worker_run", read)).result.structuredContent).toEqual(normal);
  await env.DB.prepare("UPDATE worker_starts SET result=? WHERE request_id=?")
    .bind(JSON.stringify({ ...report, artifacts: 123 }), key)
    .run();
  expect((await tool("get_worker_run", read)).result.structuredContent).toEqual(normal);
});

it("stores and returns one private plain-text artifact only for an exact owned terminal run", async () => {
  const args = { ...target, request_id: "owned-text-deliverable" };
  const marker = "Actual text deliverable 🍎\nNo attachment URL.";
  expect(
    (await tool("submit_worker_start", { ...input, ...args, kind: "codex" })).error,
  ).toBeUndefined();
  await call(`${runner}poll`, undefined, "relay");
  const key = await externalStartId("client", args.request_id);
  expect((await call(`${runner}${key}/claim`, {}, "relay")).body.start.status).toBe("starting");
  const claimed = (await tool("get_worker_run", args)).result.structuredContent;
  const report = {
    lease_id: claimed.lease_id,
    task_id: claimed.task_id,
    status: "done",
    summary: "Proof attached",
    text_artifact: marker,
    artifacts: [],
  };
  expect(
    (
      await call(
        "artifacts",
        {
          kind: "worker_text",
          ref: "art_0000000000000000",
          task_id: claimed.task_id,
          lease_id: claimed.lease_id,
          data: { text: marker },
        },
        "hub",
        "PUT",
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await call(
        "events",
        {
          type: "worker.text_artifact",
          task_id: claimed.task_id,
          lease_id: claimed.lease_id,
          payload: { artifact_id: "art_0000000000000000" },
        },
        "hub",
      )
    ).status,
  ).toBe(403);
  const finish = (version: number) =>
    call(
      `${runner}${key}/report`,
      {
        status: "finished",
        lease_id: claimed.lease_id,
        version,
        result: report,
      },
      "relay",
    );
  expect((await finish(claimed.version + 1)).status).toBe(409);
  expect((await tool("get_worker_run", args)).result.structuredContent.result).not.toHaveProperty(
    "text_artifact",
  );
  expect((await finish(claimed.version)).status).toBe(200);
  expect((await finish(claimed.version)).status).toBe(409);
  const result = (await tool("get_worker_run", args)).result.structuredContent;
  expect(result).toMatchObject({
    task_status: "done",
    status: "finished",
    result: {
      report_status: "done",
      text_artifact: {
        id: expect.stringMatching(/^art_/),
        content_type: "text/plain",
        text: marker,
        source: "untrusted_worker_artifact",
      },
    },
  });
  expect((await tool("get_worker_run", args, foreign)).error?.data?.code).toBe("not_found");
  expect((await tool("get_worker_run", { ...args, project_id: "game" })).error?.data?.code).toBe(
    "not_found",
  );
  const metadata = (
    await tool(
      "list_task_artifacts",
      {
        project_id: "quartetto",
        task_id: claimed.task_id,
      },
      observer,
    )
  ).result.structuredContent;
  expect(JSON.stringify(metadata)).not.toContain(marker);
  expect(metadata).toMatchObject({ artifacts: [{ kind: "worker_text" }] });
  const metadataOnly = (await tool("get_worker_run", { ...args, include_result_summary: false }))
    .result.structuredContent;
  expect(metadataOnly.result).not.toHaveProperty("summary");
  expect(metadataOnly.result).not.toHaveProperty("text_artifact");
  const persistedResult = await env.DB.prepare(
    "SELECT result FROM worker_starts WHERE request_id=?",
  )
    .bind(key)
    .first<string>("result");
  expect(persistedResult).not.toContain("text_artifact");
  expect(persistedResult).not.toContain("Actual text deliverable");
  const eventRows = await env.DB.prepare("SELECT payload FROM events WHERE task_id=?")
    .bind(claimed.task_id)
    .all();
  expect(JSON.stringify(eventRows)).not.toContain("Actual text deliverable");
  const artifacts = await call(`artifacts?task_id=${claimed.task_id}`);
  expect(artifacts.body.items).toHaveLength(1);
  expect(artifacts.body.items[0].data).toEqual({});

  // The owned report does not make an unrelated artifact row readable.
  await env.DB.prepare("UPDATE artifacts SET lease_id=NULL WHERE task_id=? AND kind='worker_text'")
    .bind(claimed.task_id)
    .run();
  expect((await tool("get_worker_run", args)).result.structuredContent.result).not.toHaveProperty(
    "text_artifact",
  );
});

it("leaves a pre-existing REST submission unowned by lifecycle tools even after a matching retry", async () => {
  const args = { ...target, request_id: "rest-lifecycle" };
  const brief = { ...input, ...args, kind: "codex" };
  // Rows received before authenticated MCP ownership have no principal.
  const stamp = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO external_start_inbox(client_id,request_id,input,status,created_at,updated_at) VALUES('client',?,?,'pending',?,?)",
  )
    .bind(
      args.request_id,
      JSON.stringify({
        goal: brief.goal,
        acceptance: brief.acceptance,
        request_id: args.request_id,
        project_id: args.project_id,
        kind: brief.kind,
      }),
      stamp,
      stamp,
    )
    .run();
  expect((await tool("submit_worker_start", brief)).error?.data?.code).toBe("not_found");
  await call(`${runner}poll`, undefined, "relay");
  const key = await externalStartId("client", args.request_id);
  expect((await call(`${runner}${key}/claim`, {}, "relay")).status).toBe(404);
  expect((await tool("get_worker_start", args)).error?.data?.code).toBe("not_found");
  expect((await tool("get_worker_run", args)).error?.data?.code).toBe("not_found");
});

it("端末の Muse と Runner の再起動を依頼し、Runner の受け取りと結果を同じ request_id で読める", async () => {
  const restart = (request_id: string, target: string, token = owner) =>
    tool(
      "restart_host_service",
      { project_id: "quartetto", request_id, host_id: "mac-a", target },
      token,
    );
  expect((await restart("rst-muse", "muse", observer)).error?.data?.code).toBe("forbidden");
  expect((await restart("rst-muse", "muse")).result.structuredContent).toMatchObject({
    status: "pending",
    target: "muse",
  });
  expect((await restart("rst-muse-2", "muse")).error?.data?.code).toBe("already_exists");
  const poll = (started_at?: string) =>
    call(
      `${runner}poll?kinds=codex${started_at ? `&started_at=${encodeURIComponent(started_at)}` : ""}`,
      undefined,
      "relay",
    );
  const order = (await poll()).body.restart;
  expect(order).toMatchObject({ target: "muse" });
  const report = (body: unknown) => call(`${runner}restarts/${order.id}`, body, "relay");
  expect((await report({ status: "running" })).status).toBe(200);
  expect((await poll()).body.restart).toBeNull();
  expect(
    (await report({ status: "succeeded", result: { stopped: 1, sign_in: "signed_in" } })).status,
  ).toBe(200);
  expect((await restart("rst-muse", "muse")).result.structuredContent).toMatchObject({
    status: "succeeded",
    result: { stopped: 1, sign_in: "signed_in" },
  });

  expect((await restart("rst-runner", "runner")).result.structuredContent).toMatchObject({
    status: "pending",
  });
  const runnerOrder = (await poll()).body.restart;
  expect(
    (await call(`${runner}restarts/${runnerOrder.id}`, { status: "running" }, "relay")).status,
  ).toBe(200);
  // Runner の成功は Runner 自身の報告ではなく、起動し直した Runner の poll で決まる
  expect(
    (await call(`${runner}restarts/${runnerOrder.id}`, { status: "succeeded" }, "relay")).status,
  ).toBe(409);
  await poll(new Date(Date.now() - 60_000).toISOString());
  expect((await restart("rst-runner", "runner")).result.structuredContent).toMatchObject({
    status: "running",
  });
  await poll(new Date(Date.now() + 1_000).toISOString());
  expect((await restart("rst-runner", "runner")).result.structuredContent).toMatchObject({
    status: "succeeded",
  });

  expect((await restart("rst-late", "muse")).result.structuredContent).toMatchObject({
    status: "pending",
  });
  await expireHostRestarts(env, Date.now() + RESTART_TIMEOUT_MS + 1_000);
  expect((await restart("rst-late", "muse")).result.structuredContent).toMatchObject({
    status: "failed",
    reason: "runner_absent",
  });
});

it("Muse を許可された主体にだけ、定期の使用量の取得から見た Muse の状態を返す", async () => {
  const listed = (await rpc("tools/list", {}, owner)).result.tools as unknown as {
    name: string;
    inputSchema: { required: string[] };
  }[];
  expect(listed.find((t) => t.name === "get_muse_status")?.inputSchema.required).toEqual([
    "project_id",
  ]);
  expect((await tool("get_muse_status", { project_id: "quartetto" })).error?.data?.code).toBe(
    "forbidden",
  );
  const clients = env.EXTERNAL_START_CLIENTS;
  env.EXTERNAL_START_CLIENTS = JSON.stringify(
    JSON.parse(clients ?? "[]").map((c: { kinds: string[] }) => ({
      ...c,
      kinds: [...c.kinds, "muse"],
    })),
  );
  try {
    const measured_at = new Date().toISOString();
    const windows = [{ kind: "seven_day", percent_used: 40, resets_at: null }];
    await env.DB.prepare(
      `INSERT INTO pools(id,capacity,description,usage,usage_failed_at,usage_failure,created_at,updated_at)
       VALUES ('muse-subscription',NULL,'',?,?,'unauthenticated',?,?)
       ON CONFLICT(id) DO UPDATE SET usage=excluded.usage,usage_failed_at=excluded.usage_failed_at,usage_failure=excluded.usage_failure`,
    )
      .bind(
        JSON.stringify({ windows, level: "ok", measured_at }),
        "2025-01-01T00:00:00.000Z",
        measured_at,
        measured_at,
      )
      .run();
    expect(
      (await tool("get_muse_status", { project_id: "quartetto" })).result.structuredContent,
    ).toEqual({
      sign_in: "signed_in",
      app: "responding",
      usage: { windows, level: "ok", measured_at },
      paused_until: null,
      last_failure: null,
    });
  } finally {
    env.EXTERNAL_START_CLIENTS = clients;
  }
});
