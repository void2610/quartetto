import { createHmac } from "node:crypto";
import { beforeAll, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { sha256Hex } from "../src/auth.js";
import { createConsoleService } from "../src/console-service.js";
import { fetchHub } from "../src/http.js";
import { createTaskEventScheduler, deliverMcpEvents, mcpRpc } from "../src/mcp-events.js";
import { writeTask } from "../src/task-write.js";
import { call, env, input, runner } from "./runner-fixture.js";

const token = "a".repeat(43);
const foreign = "b".repeat(43);
const key = Buffer.alloc(32, 7).toString("base64");
const verificationKey = Buffer.alloc(32, 6).toString("base64");
const path = "/mcp";
const url = "https://connectors.api.openai.com/events/test-callback";
const subscribe = (name: string, project = "quartetto", target = url) => ({
  name,
  arguments: { project_id: project },
  delivery: { mode: "webhook", url: target, secret: `whsec_${verificationKey}` },
  cursor: null,
});

let owners: string;
beforeAll(async () => {
  owners = JSON.stringify([
    { id: "owner-a", token_sha256: await sha256Hex(token), projects: ["quartetto"] },
    { id: "owner-b", token_sha256: await sha256Hex(foreign), projects: ["game"] },
  ]);
  env.MCP_EVENTS_CLIENTS = owners;
  env.MCP_EVENTS_ENCRYPTION_KEY = key;
});

function transport(
  options: {
    challenge?: "fail" | "redirect" | "oversize";
    eventStatuses?: number[];
    signingKeys?: string[];
    blockedBody?: boolean;
  } = {},
) {
  const bodies: Record<string, unknown>[] = [];
  let checks = 0;
  const fetch = (async (target, init) => {
    expect(String(target)).toBe(url);
    expect(init?.redirect).toBe("manual");
    const headers = new Headers(init?.headers);
    expect(headers.get("X-MCP-Subscription-Id")).toMatch(/^sub_[a-f0-9]{64}$/);
    const raw = String(init?.body);
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(262_144);
    const data = JSON.parse(raw);
    const signatures = (options.signingKeys ?? [verificationKey])
      .map((base64) =>
        createHmac("sha256", Buffer.from(base64, "base64"))
          .update(`${headers.get("webhook-id")}.${headers.get("webhook-timestamp")}.${raw}`)
          .digest("base64"),
      )
      .map((mac) => `v1,${mac}`);
    expect(headers.get("webhook-signature")).toBe(signatures.join(" "));
    if (data.type === "verification") {
      checks++;
      if (options.challenge === "redirect")
        return new Response(null, { status: 302, headers: { Location: "https://example.com" } });
      return Response.json({
        challenge: options.challenge === "fail" ? "different" : data.challenge,
        ...(options.challenge === "oversize" ? { padding: "x".repeat(4096) } : {}),
      });
    }
    expect(headers.get("webhook-id")).toBe(data.eventId);
    bodies.push(data);
    return new Response(
      options.blockedBody ? new ReadableStream({ cancel: () => new Promise(() => {}) }) : null,
      {
        status: options.eventStatuses?.[bodies.length - 1] ?? (options.blockedBody ? 202 : 204),
      },
    );
  }) as typeof globalThis.fetch;
  return {
    fetch,
    bodies,
    get checks() {
      return checks;
    },
  };
}

async function rpc(method: string, params: unknown, endpoint: typeof fetch, bearer = token) {
  const res = await mcpRpc(
    new Request(`https://localhost${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    env,
    endpoint,
  );
  return res.json() as Promise<{
    result: {
      id: string;
      structuredContent: { status: string; worker_status?: string };
      tools: { name: string; annotations: { destructiveHint?: boolean } }[];
    };
    error?: { code: number; data?: { reason: string } };
  }>;
}

it("does not expose hosted MCP without its own credentials and does not accept Hub auth", async () => {
  const app = createApp();
  const invoke = (authorization: string) =>
    app.request(
      path,
      {
        method: "POST",
        headers: { Authorization: authorization },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "events/list" }),
      },
      env,
    );
  env.MCP_EVENTS_CLIENTS = undefined;
  expect((await invoke(`Bearer ${token}`)).status).toBe(404);
  env.MCP_EVENTS_CLIENTS = owners;
  expect((await invoke("Bearer hub")).status).toBe(401);
  const catalog = (await (await invoke(`Bearer ${token}`)).json()) as {
    result: { events: { name: string }[] };
  };
  expect(catalog.result.events.map((event) => event.name)).toEqual([
    "task.stalled",
    "task.completed",
  ]);
});

it("scopes subscriptions and verifies the callback before encrypted storage", async () => {
  const mock = transport();
  const add = (project: string, path?: string, fetching = mock.fetch, bearer = token) =>
    rpc("events/subscribe", subscribe("task.completed", project, path), fetching, bearer);
  expect((await add("game")).error?.code).toBe(-32001);
  for (const bad of [
    "http://connectors.api.openai.com/events",
    "https://connectors.api.openai.com@127.0.0.1/events",
    "https://connectors.api.openai.com.example.com/events",
    "https://connectors.api.openai.com:8080/events",
  ]) {
    expect((await add("quartetto", bad)).error?.data?.reason).toBe("invalid_url");
  }
  expect(mock.checks).toBe(0);
  expect(
    (await add("quartetto", undefined, transport({ challenge: "fail" }).fetch)).error?.data?.reason,
  ).toBe("challenge_failed");
  expect(
    (await add("quartetto", undefined, transport({ challenge: "redirect" }).fetch)).error?.data
      ?.reason,
  ).toBe("callback_http_error");
  expect(
    (await add("quartetto", undefined, transport({ challenge: "oversize" }).fetch)).error?.data
      ?.reason,
  ).toBe("challenge_failed");
  const first = await rpc(
    "events/subscribe",
    { ...subscribe("task.completed"), _meta: { progressToken: 1 } },
    mock.fetch,
  );
  expect(first.result.id).toMatch(/^sub_[a-f0-9]{64}$/);
  expect((await add("quartetto")).result.id).toBe(first.result.id);
  expect(mock.checks).toBe(1);
  expect(
    await env.DB.prepare("SELECT secret_ciphertext FROM mcp_event_subscriptions WHERE id=?")
      .bind(first.result.id)
      .first("secret_ciphertext"),
  ).not.toContain(verificationKey);
  const unsubscribe = {
    ...subscribe("task.completed"),
    delivery: { mode: "webhook", url },
    cursor: undefined,
  };
  expect((await rpc("events/unsubscribe", unsubscribe, mock.fetch, foreign)).result).toEqual({});
  expect(
    await env.DB.prepare("SELECT count(*) n FROM mcp_event_subscriptions WHERE id=?")
      .bind(first.result.id)
      .first("n"),
  ).toBe(1);
});

it("delivers only authoritative completion; persists stable ID and retries exactly the same body", async () => {
  const mock = transport({ eventStatuses: [503, 204] });
  const target = await call("tasks", { project_id: "quartetto", title: "completion" });
  const other = await call("tasks", { project_id: "game", title: "not my project" });
  const close = (task: string, status: string) =>
    writeTask(env, (write) =>
      write({
        kind: "status",
        id: task,
        status,
        updatedAt: new Date().toISOString(),
      }),
    );
  await close(other.body.id, "done");
  await env.DB.prepare(
    "INSERT INTO events(task_id,type,payload,created_at) VALUES (?,'worker.status',?,?)",
  )
    .bind(target.body.id, '{"state":"finished"}', new Date().toISOString())
    .run();
  await deliverMcpEvents(env, mock.fetch);
  expect(mock.bodies).toEqual([]);
  const immediate: Promise<void>[] = [];
  env.scheduleTaskEvent = (taskId, occurredAt) => {
    immediate.push(deliverMcpEvents(env, mock.fetch, { taskId, occurredAt }));
  };
  try {
    await close(target.body.id, "done");
    expect(immediate).toHaveLength(1);
    await Promise.all([...immediate, deliverMcpEvents(env, mock.fetch)]);
  } finally {
    env.scheduleTaskEvent = undefined;
  }
  const read = () =>
    env.DB.prepare("SELECT status,attempts,response_code FROM mcp_event_deliveries").first<{
      status: string;
      attempts: number;
      response_code: number;
    }>();
  expect(await read()).toEqual({ status: "pending", attempts: 1, response_code: 503 });
  expect(mock.bodies).toHaveLength(1);
  expect(mock.bodies[0]).toMatchObject({
    name: "task.completed",
    data: { task_id: target.body.id, project_id: "quartetto" },
    cursor: null,
  });
  await env.DB.prepare("UPDATE mcp_event_deliveries SET due_at=0").run();
  await deliverMcpEvents(env, mock.fetch);
  await deliverMcpEvents(env, mock.fetch);
  expect(mock.bodies).toHaveLength(2);
  expect(mock.bodies[0]).toEqual(mock.bodies[1]);
  expect(await read()).toEqual({ status: "accepted", attempts: 2, response_code: 204 });

  const status = await rpc(
    "tools/call",
    {
      name: "get_task_status",
      arguments: {
        project_id: "quartetto",
        task_id: target.body.id,
      },
    },
    mock.fetch,
  );
  expect(status.result.structuredContent.status).toBe("done");
  const wrapped = await rpc(
    "tools/call",
    {
      name: "get_task_status",
      arguments: { project_id: "quartetto", task_id: "nonexistent-stage-fixture" },
      _meta: { progressToken: 1 },
    },
    mock.fetch,
  );
  expect(wrapped.result).toMatchObject({
    content: [{ type: "text", text: "Task not found." }],
    isError: true,
  });
  expect(
    (
      await rpc(
        "tools/call",
        {
          name: "get_task_status",
          arguments: { project_id: "quartetto", task_id: target.body.id, extra: "refused" },
        },
        mock.fetch,
      )
    ).error?.code,
  ).toBe(-32602);
  expect(
    (
      await rpc(
        "tools/call",
        {
          name: "get_task_status",
          arguments: {
            project_id: "game",
            task_id: other.body.id,
          },
        },
        mock.fetch,
      )
    ).error?.code,
  ).toBe(-32001);

  await close(target.body.id, "open");
  await close(target.body.id, "done");
  await rpc(
    "events/unsubscribe",
    {
      ...subscribe("task.completed"),
      delivery: { mode: "webhook", url },
      cursor: undefined,
    },
    mock.fetch,
  );
  await deliverMcpEvents(env, mock.fetch);
  expect(mock.bodies).toHaveLength(2);
});

it("the Worker schedules callback work after a real task transition, not an unrelated request", async () => {
  const mock = transport();
  const installed = subscribe("task.completed");
  await rpc("events/subscribe", installed, mock.fetch);
  const task = (await call("tasks", { project_id: "quartetto", title: "worker dispatch" })).body.id;
  const waiting: Promise<unknown>[] = [];
  const ctx: ExecutionContext = {
    waitUntil: (p) => {
      waiting.push(p);
    },
  } as ExecutionContext;
  vi.stubGlobal("fetch", mock.fetch);
  try {
    expect((await fetchHub(new Request("https://local/v1/health"), env, ctx)).status).toBe(200);
    expect(waiting).toEqual([]);
    // Exercise the production state fold and write path; seed a fixture representing an older completed task.
    await env.DB.prepare(
      "INSERT INTO events(task_id,type,payload,created_at) VALUES (?,'task.state_seed',?,?)",
    )
      .bind(task, '{"to":"done"}', new Date().toISOString())
      .run();
    const tick = new Request("https://local/v1/events", {
      method: "POST",
      headers: { Authorization: "Bearer hub", "Content-Type": "application/json" },
      body: JSON.stringify({
        task_id: task,
        type: "worker.status",
        payload: { state: "finished" },
      }),
    });
    expect((await fetchHub(tick, env, ctx)).status).toBe(201);
    expect(waiting).toHaveLength(1);
    await Promise.all(waiting);
    expect(mock.bodies).toEqual([
      expect.objectContaining({
        name: "task.completed",
        data: { task_id: task, project_id: "quartetto" },
      }),
    ]);
  } finally {
    vi.unstubAllGlobals();
    await rpc(
      "events/unsubscribe",
      { ...installed, delivery: { mode: "webhook", url }, cursor: undefined },
      mock.fetch,
    );
  }
});

it("also immediately delivers an authoritative human completion through Console RPC", async () => {
  const mock = transport();
  const subscription = subscribe("task.completed");
  await rpc("events/subscribe", subscription, mock.fetch);
  const { body: task } = await call("tasks", {
    project_id: "quartetto",
    title: "human completion",
    data: {
      waiting_on: "human",
      summary: "要約",
      human_action: "実機で音を聞いてください",
      why_human: "実機の音は人が耳で聞くしかない",
      human_where: "browser",
    },
  });
  const waiting: Promise<unknown>[] = [];
  const service = createConsoleService(env.DB, {
    scheduleTaskEvent: createTaskEventScheduler(env, {
      waitUntil(promise) {
        waiting.push(promise);
      },
    }),
  });
  vi.stubGlobal("fetch", mock.fetch);
  try {
    await service.postMessage({ action: "go", ref: task.id, text: "完了にする" });
    expect(waiting).toHaveLength(1);
    await Promise.all(waiting);
    expect(mock.bodies).toEqual([
      expect.objectContaining({
        name: "task.completed",
        data: { project_id: "quartetto", task_id: task.id },
      }),
    ]);
  } finally {
    vi.unstubAllGlobals();
    await rpc(
      "events/unsubscribe",
      { ...subscription, delivery: { mode: "webhook", url }, cursor: undefined },
      mock.fetch,
    );
  }
});

it("rotates verified signing keys with limited overlap and accepts without consuming the callback body", async () => {
  const nextKey = Buffer.alloc(32, 8).toString("base64");
  const create = subscribe("task.completed");
  const original = await rpc("events/subscribe", create, transport().fetch);
  const refresh = {
    ...create,
    delivery: { ...create.delivery, secret: `whsec_${nextKey}` },
  };
  const next = transport({ signingKeys: [nextKey] });
  expect((await rpc("events/subscribe", refresh, next.fetch)).result.id).toBe(original.result.id);
  expect(next.checks).toBe(1);
  expect((await rpc("events/subscribe", refresh, next.fetch)).result.id).toBe(original.result.id);
  expect(next.checks).toBe(1);

  const task = (await call("tasks", { project_id: "quartetto", title: "key rotation" })).body.id;
  const finish = async () => {
    const occurredAt = new Date().toISOString();
    await writeTask(env, (write) =>
      write({ kind: "status", id: task, status: "done", updatedAt: occurredAt }),
    );
    return { taskId: task, occurredAt };
  };
  const both = transport({ signingKeys: [nextKey, verificationKey], blockedBody: true });
  await deliverMcpEvents(env, both.fetch, await finish());
  expect(both.bodies).toHaveLength(1);
  expect(
    await env.DB.prepare(
      "SELECT status, response_code FROM mcp_event_deliveries WHERE subscription_id=?",
    )
      .bind(original.result.id)
      .first(),
  ).toEqual({ status: "accepted", response_code: 202 });

  await env.DB.prepare("UPDATE mcp_event_subscriptions SET previous_secret_until=0 WHERE id=?")
    .bind(original.result.id)
    .run();
  await writeTask(env, (write) =>
    write({ kind: "status", id: task, status: "open", updatedAt: new Date().toISOString() }),
  );
  await deliverMcpEvents(env, next.fetch, await finish());
  expect(next.bodies).toHaveLength(1);
  await rpc(
    "events/unsubscribe",
    { ...create, delivery: { mode: "webhook", url }, cursor: undefined },
    next.fetch,
  );
});

it("emits one stall after continuous positive samples in owned runner reports, not mere silence", async () => {
  const mock = transport();
  expect(
    (await rpc("events/subscribe", subscribe("task.stalled"), mock.fetch)).result,
  ).toBeDefined();
  const request = { ...input, request_id: "stall-test" };
  const queued = await call("starts", request, "dot");
  const found = (await call(`${runner}${request.request_id}/claim`, {}, "relay")).body.start;
  expect(found).toHaveProperty("lease_id");
  const zero = Date.now();
  const activity = {
    activity_text: "progress appeared",
    last_activity_at: new Date(zero).toISOString(),
  };
  let version = found.version;
  const report = async (quiet: boolean, bearer = "relay") => {
    const next = await call(
      `${runner}${request.request_id}/report`,
      {
        status: "running",
        lease_id: found.lease_id,
        external_ref: { run_dir: "/tmp/quartetto-test" },
        version,
        activity,
        ...(quiet ? { progress_observation: "confirmed_idle" } : {}),
      },
      bearer,
    );
    if (next.status === 200) version = next.body.version;
    return next.status;
  };
  const stalled = () =>
    env.DB.prepare(
      "SELECT count(*) AS n FROM mcp_task_events WHERE event_name='task.stalled'",
    ).first("n");
  const wake = vi.fn<NonNullable<typeof env.scheduleTaskEvent>>();
  env.scheduleTaskEvent = wake;
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    expect(await report(false)).toBe(200);
    expect(await report(true, "other")).toBe(403);
    vi.setSystemTime(zero + 30 * 60_000);
    expect(await report(false)).toBe(200); // no positive sample, even with very old last progress
    expect(await stalled()).toBe(0);
    expect(await report(true)).toBe(200);
    vi.setSystemTime(zero + 41 * 60_000);
    expect(await report(true)).toBe(200); // a long observation gap restarts the clock
    expect(await stalled()).toBe(0);
    for (let i = 1; i <= 22; i++) {
      vi.setSystemTime(zero + 41 * 60_000 + i * 30_000);
      expect(await report(true)).toBe(200);
    }
    expect(await stalled()).toBe(1);
    expect(wake).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
    env.scheduleTaskEvent = undefined;
  }
  const [taskId, occurredAt] = wake.mock.calls[0] ?? ["", ""];
  await deliverMcpEvents(env, mock.fetch, { taskId, occurredAt });
  expect(mock.bodies).toEqual([
    expect.objectContaining({
      name: "task.stalled",
      data: {
        project_id: "quartetto",
        task_id: queued.body.task_id,
        lease_id: found.lease_id,
        last_progress_at: activity.last_activity_at,
      },
    }),
  ]);
});

it("MCP writes require their own narrow start grant and share the existing external queue", async () => {
  const mock = transport();
  const control = (name: string, args: Record<string, unknown> = {}) =>
    rpc("tools/call", { name, arguments: args }, mock.fetch);
  const request = { ...input, kind: "codex", request_id: "from-mcp" };
  expect((await control("submit_worker_start", request)).error?.code).toBe(-32001);
  env.MCP_EVENTS_CLIENTS = JSON.stringify([
    {
      id: "owner-a",
      token_sha256: await sha256Hex(token),
      projects: ["quartetto"],
      start_client_id: "app-start",
    },
  ]);
  const alternateKey = "c".repeat(43);
  env.EXTERNAL_START_CLIENTS = JSON.stringify([
    {
      id: "app-start",
      token_sha256: await sha256Hex(alternateKey),
      projects: ["quartetto", "game"],
      kinds: ["codex"],
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    },
  ]);
  try {
    const list = await rpc("tools/list", {}, mock.fetch);
    expect(
      list.result.tools.find((tool) => tool.name === "submit_worker_start")?.annotations,
    ).toMatchObject({ destructiveHint: true });
    expect(
      (await control("submit_worker_start", { ...request, project_id: "game" })).error?.code,
    ).toBe(-32001);
    expect((await control("submit_worker_start", { ...request, kind: "muse" })).error?.code).toBe(
      -32000,
    );
    expect((await control("submit_worker_start", request)).result.structuredContent.status).toBe(
      "pending",
    );
    expect((await call("external/starts", request, alternateKey)).body.status).toBe("pending");
    const count = await env.DB.prepare(
      "SELECT count(*) n FROM external_start_inbox WHERE client_id='app-start' AND request_id=?",
    )
      .bind(request.request_id)
      .first("n");
    expect(count).toBe(1);
    await call(`${runner}poll`, undefined, "relay");
    const status = (
      await control("get_worker_start", {
        project_id: "quartetto",
        request_id: request.request_id,
      })
    ).result.structuredContent;
    expect(status.worker_status).toBe("queued");
  } finally {
    env.MCP_EVENTS_CLIENTS = owners;
    env.EXTERNAL_START_CLIENTS = undefined;
  }
});
