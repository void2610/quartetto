import { createHmac } from "node:crypto";
import { beforeAll, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { sha256Hex } from "../src/auth.js";
import { externalStartId } from "../src/external-clients.js";
import { fetchHub } from "../src/http.js";
import { deliverMcpEvents, mcpRpc } from "../src/mcp-events.js";
import { scheduled } from "../src/scheduled.js";
import { writeTask } from "../src/task-write.js";
import { startOnMcp } from "./mcp-fixture.js";
import { recordReads } from "./read-cost.js";
import { call, env, input, runner } from "./runner-fixture.js";

const token = "a".repeat(43);
const foreign = "b".repeat(43);
const key = Buffer.alloc(32, 7).toString("base64");
const verificationKey = Buffer.alloc(32, 6).toString("base64");
const path = "/mcp";
const url = "https://callbacks.example.com/events/test-callback";
const second = "https://hooks.example.net/custom/receiver";
const expiry = () => new Date(Date.now() + 6 * 60 * 60_000).toISOString();
const policy = JSON.stringify([new URL(url).origin, new URL(second).origin]);
const subscribe = (name: string, project = "quartetto", target = url) => ({
  name,
  arguments: { project_id: project },
  delivery: { mode: "webhook", url: target, secret: `whsec_${verificationKey}` },
  cursor: null,
});

let owners: string;
beforeAll(async () => {
  owners = JSON.stringify([
    {
      id: "owner-a",
      token_sha256: await sha256Hex(token),
      projects: ["quartetto"],
      expires_at: expiry(),
    },
    {
      id: "owner-b",
      token_sha256: await sha256Hex(foreign),
      projects: ["game"],
      expires_at: expiry(),
    },
  ]);
  env.MCP_ENABLED = "1";
  env.MCP_EVENTS_CLIENTS = owners;
  env.MCP_EVENTS_ENCRYPTION_KEY = key;
  env.MCP_WEBHOOK_ORIGINS = policy;
  env.MCP_STALLED_EVENTS_ENABLED = "1";
});

function transport(
  options: {
    challenge?: "fail" | "redirect" | "oversize";
    eventStatuses?: number[];
    signingKeys?: string[];
    blockedBody?: boolean;
    target?: string;
  } = {},
) {
  const bodies: Record<string, unknown>[] = [];
  let checks = 0;
  const fetch = (async (target, init) => {
    expect(String(target)).toBe(options.target ?? url);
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
  env.MCP_ENABLED = undefined;
  expect((await invoke(`Bearer ${token}`)).status).toBe(404);
  env.MCP_ENABLED = "1";
  env.MCP_EVENTS_CLIENTS = undefined;
  expect((await invoke(`Bearer ${token}`)).status).toBe(401);
  env.MCP_EVENTS_CLIENTS = owners;
  expect((await invoke("Bearer hub")).status).toBe(401);
  const catalog = (await (await invoke(`Bearer ${token}`)).json()) as {
    result: { events: { name: string }[] };
  };
  expect(catalog.result.events.map((event) => event.name)).toEqual([
    "task.stalled",
    "task.completed",
    "worker.status",
    "worker.needs_input",
    "instruction.status",
    "loop",
  ]);
});

it("uses standard HTTP and separately restricts browser Origin; empty webhook policy leaves read tools available", async () => {
  const app = createApp();
  const secured = {
    ...env,
    MCP_WEBHOOK_ORIGINS: undefined,
    MCP_EVENTS_ENCRYPTION_KEY: undefined,
    MCP_CLIENT_ORIGINS: JSON.stringify(["https://mcp-client.example.org"]),
  };
  const endpoint = "https://worker.example.net/mcp";
  const hit = (method: string, body?: unknown, origin?: string) =>
    app.fetch(
      new Request(endpoint, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          ...(origin !== undefined ? { Origin: origin } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      }),
      secured,
    );
  const rpcBody = (method: string) => ({ jsonrpc: "2.0", id: 1, method, params: {} });
  expect((await hit("GET")).status).toBe(405);
  expect((await hit("POST", rpcBody("tools/list"), "null")).status).toBe(403);
  expect((await hit("POST", rpcBody("tools/list"), "https://callbacks.example.com")).status).toBe(
    403,
  );
  expect((await hit("POST", rpcBody("tools/list"), "https://worker.example.net")).status).toBe(200);
  expect(
    (await hit("OPTIONS", undefined, "https://mcp-client.example.org")).headers.get(
      "Access-Control-Allow-Origin",
    ),
  ).toBe("https://mcp-client.example.org");
  expect((await hit("POST", rpcBody("tools/list"))).status).toBe(200);
  const initialized = await hit("POST", { jsonrpc: "2.0", method: "notifications/initialized" });
  expect(initialized.status).toBe(202);
  expect(await initialized.text()).toBe("");
  const init = await (await hit("POST", rpcBody("initialize"))).json();
  expect(init).toMatchObject({ result: { capabilities: { tools: {} } } });
  expect(init).not.toHaveProperty("result.capabilities.events");
  expect(init).not.toHaveProperty("result.instructions");
});

it("rejects expired or revoked service credentials and does not advertise stalled by default", async () => {
  const app = createApp();
  const fixture = { ...env, MCP_STALLED_EVENTS_ENABLED: undefined };
  const query = (bindings: typeof env, method: string) =>
    app.request(
      "/mcp",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
      },
      bindings,
    );
  const catalogue = (await (await query(fixture, "events/list")).json()) as {
    result: { events: { name: string }[] };
  };
  expect(catalogue.result.events.map((e) => e.name)).toEqual([
    "task.completed",
    "worker.status",
    "worker.needs_input",
    "instruction.status",
    "loop",
  ]);
  expect((await query({ ...fixture, MCP_EVENTS_CLIENTS: "[]" }, "tools/list")).status).toBe(401);
  expect(
    (
      await query(
        {
          ...fixture,
          MCP_EVENTS_CLIENTS: JSON.stringify([
            {
              id: "expired",
              token_sha256: await sha256Hex(token),
              projects: ["quartetto"],
              expires_at: new Date(Date.now() - 60_000).toISOString(),
            },
          ]),
        },
        "tools/list",
      )
    ).status,
  ).toBe(401);
});

it("allows two unrelated trusted origins, blocks private targets and removes egress permission on config change", async () => {
  const alternate = transport({ target: second });
  const completed = subscribe("task.completed", "quartetto", second);
  const registered = await rpc("events/subscribe", completed, alternate.fetch);
  expect(registered.result.id).toMatch(/^sub_/);
  expect(alternate.checks).toBe(1);
  try {
    env.MCP_WEBHOOK_ORIGINS = JSON.stringify([new URL(url).origin, "https://127.0.0.1"]);
    expect((await rpc("events/subscribe", completed, alternate.fetch)).error?.code).toBe(-32001);
    env.MCP_WEBHOOK_ORIGINS = JSON.stringify([new URL(url).origin]);
    expect((await rpc("events/subscribe", completed, alternate.fetch)).error?.data?.reason).toBe(
      "invalid_url",
    );
    const task = (
      await call("tasks", { project_id: "quartetto", title: "callback origin revoked" })
    ).body.id;
    await writeTask(env, (write) =>
      write({ kind: "status", id: task, status: "done", updatedAt: new Date().toISOString() }),
    );
    await deliverMcpEvents(env, alternate.fetch);
    expect(alternate.bodies).toEqual([]);
  } finally {
    env.MCP_WEBHOOK_ORIGINS = policy;
    await rpc(
      "events/unsubscribe",
      { ...completed, delivery: { mode: "webhook", url: second }, cursor: undefined },
      alternate.fetch,
    );
  }
});

it("rotating a service token cannot revive subscriptions for the old credential", async () => {
  const mock = transport();
  const params = subscribe("task.completed");
  const installed = await rpc("events/subscribe", params, mock.fetch);
  expect(installed.result.id).toMatch(/^sub_/);
  try {
    env.MCP_EVENTS_CLIENTS = JSON.stringify([
      {
        id: "owner-a",
        token_sha256: await sha256Hex("q".repeat(43)),
        projects: ["quartetto"],
        expires_at: expiry(),
      },
    ]);
    const task = (await call("tasks", { project_id: "quartetto", title: "service token rotated" }))
      .body.id;
    await writeTask(env, (write) =>
      write({ kind: "status", id: task, status: "done", updatedAt: new Date().toISOString() }),
    );
    await deliverMcpEvents(env, mock.fetch);
    expect(mock.bodies).toEqual([]);
    expect(
      await env.DB.prepare("SELECT status FROM mcp_event_deliveries WHERE subscription_id=?")
        .bind(installed.result.id)
        .first("status"),
    ).toBe("failed");
  } finally {
    env.MCP_EVENTS_CLIENTS = owners;
    await rpc(
      "events/unsubscribe",
      { ...params, delivery: { mode: "webhook", url }, cursor: undefined },
      mock.fetch,
    );
  }
});

it("scopes subscriptions and verifies the callback before encrypted storage", async () => {
  const mock = transport();
  const add = (project: string, path?: string, fetching = mock.fetch, bearer = token) =>
    rpc("events/subscribe", subscribe("task.completed", project, path), fetching, bearer);
  expect((await add("game")).error?.code).toBe(-32001);
  for (const bad of [
    "http://callbacks.example.com/events",
    "https://callbacks.example.com@127.0.0.1/events",
    "https://callbacks.example.com.example.com/events",
    "https://callbacks.example.com:8080/events",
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

it("claims an exact task occurrence without walking the unrelated pending backlog", async () => {
  const mock = transport();
  await rpc("events/subscribe", subscribe("task.completed"), mock.fetch);
  const created = await call("tasks", { project_id: "quartetto", title: "scoped-read-cost" });
  const taskId = created.body.id;
  const at = new Date().toISOString();
  const earlier = new Date(Date.now() - 60_000).toISOString();
  const target = "scoped-read-target";
  try {
    await env.DB.prepare(`WITH RECURSIVE n(i) AS (
      SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<192
    ) INSERT INTO mcp_task_events(id,event_name,project_id,task_id,occurred_at)
      SELECT 'scoped-read-noise-'||i,'task.completed','quartetto',?,? FROM n`)
      .bind(taskId, earlier)
      .run();
    await env.DB.prepare(`INSERT INTO mcp_task_events(id,event_name,project_id,task_id,occurred_at)
      VALUES (?,'task.completed','quartetto',?,?)`)
      .bind(target, taskId, at)
      .run();
    await env.DB.prepare(
      "UPDATE mcp_event_deliveries SET due_at=0 WHERE event_id LIKE 'scoped-read-noise-%'",
    ).run();

    const measured = recordReads(env.DB);
    await deliverMcpEvents({ ...env, DB: measured.db }, mock.fetch, { taskId, occurredAt: at });
    expect(mock.bodies.map((body) => body.eventId)).toEqual([target]);
    const claim = measured.records.find(({ sql }) =>
      sql.startsWith("UPDATE mcp_event_deliveries SET claim_id"),
    );
    expect(claim?.rowsRead ?? Number.POSITIVE_INFINITY).toBeGreaterThan(0);
    expect(claim?.rowsRead ?? Number.POSITIVE_INFINITY).toBeLessThan(32);
    expect(
      await env.DB.prepare(
        "SELECT sum(attempts) AS count FROM mcp_event_deliveries WHERE event_id LIKE 'scoped-read-noise-%'",
      ).first("count"),
    ).toBe(0);
  } finally {
    await env.DB.prepare("DELETE FROM mcp_task_events WHERE id LIKE 'scoped-read-%'").run();
  }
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

it("publishes safe worker transitions and only authoritative needs-input and instruction outcomes", async () => {
  const mock = transport();
  const { key: topic, task_id: task } = await startOnMcp(env, {
    ...input,
    request_id: "lifecycle-test",
  });
  for (const name of ["worker.status", "worker.needs_input", "instruction.status"]) {
    const outside = await rpc("events/subscribe", subscribe(name, "game"), mock.fetch);
    expect(outside.result).toBeUndefined();
    expect((await rpc("events/subscribe", subscribe(name), mock.fetch)).result).toBeDefined();
  }
  const started = (await call(`${runner}${topic}/claim`, {}, "relay")).body.start;
  expect(started).toHaveProperty("lease_id");
  const lease = started.lease_id;
  let version = started.version;
  const report = async (body: Record<string, unknown>, bearer = "relay") => {
    const next = await call(
      `${runner}${topic}/report`,
      { lease_id: lease, version, ...body },
      bearer,
    );
    if (next.status === 200) version = next.body.version;
    return next.status;
  };
  const privateText = "private-example-content-never-deliver";
  const running = { status: "running", external_ref: { run_dir: "/tmp/lifecycle-fixture" } };
  expect(await report(running)).toBe(200);
  expect(await report(running)).toBe(200);
  expect(
    await report(
      { status: "held", reason: privateText, result: { state: "needs_input", text: privateText } },
      "other",
    ),
  ).toBe(403);
  expect(
    await report({
      status: "held",
      reason: privateText,
      result: { state: "needs_input", text: privateText },
    }),
  ).toBe(200);
  expect(
    await report({
      status: "held",
      reason: privateText,
      result: { state: "needs_input", text: "updated-private-content" },
    }),
  ).toBe(200);
  expect(await report(running)).toBe(200);
  const route = `leases/${lease}/instructions`;
  const target = { task_id: task, runner_request_id: topic };
  const enqueued = await call(route, {
    task_id: task,
    request_id: "secret-example-request-id",
    text: privateText,
  });
  expect(enqueued.status).toBe(200);
  const delivery = await call(`${route}/claim`, { ...target, turn_ended: true }, "relay");
  expect(delivery.body.item.text).toBe(privateText);
  const result = {
    ...target,
    delivery_id: delivery.body.item.delivery_id,
    state: "delivered",
    detail: privateText,
  };
  expect((await call(`${route}/result`, result, "other")).status).toBe(403);
  expect((await call(`${route}/result`, result, "relay")).status).toBe(200);
  expect((await call(`${route}/result`, result, "relay")).status).toBe(200);
  expect(await report({ status: "failed", reason: privateText })).toBe(200);
  await deliverMcpEvents(env, mock.fetch);
  const bodies = mock.bodies.filter(
    (event) => (event.data as { task_id: string }).task_id === task,
  );
  expect(
    bodies
      .filter((event) => event.name === "worker.status")
      .map((event) => (event.data as { status: string }).status)
      .sort(),
  ).toEqual(["failed", "needs_input", "running", "running", "starting"]);
  expect(bodies.filter((event) => event.name === "worker.needs_input")).toMatchObject([
    {
      data: { project_id: "quartetto", task_id: task, lease_id: lease, status: "needs_input" },
    },
  ]);
  const sequence = await env.DB.prepare(
    "SELECT seq FROM worker_instructions WHERE lease_id=? AND task_id=?",
  )
    .bind(lease, task)
    .first<number>("seq");
  expect(sequence).toBeGreaterThan(0);
  expect(bodies.filter((event) => event.name === "instruction.status")).toMatchObject([
    {
      data: {
        project_id: "quartetto",
        task_id: task,
        lease_id: lease,
        status: "delivered",
        instruction_seq: sequence,
      },
    },
  ]);
  const wire = JSON.stringify(bodies);
  expect(wire).not.toContain(privateText);
  expect(wire).not.toContain("secret-example-request-id");
  expect(wire).not.toContain(delivery.body.item.delivery_id);
  expect(wire).not.toContain("lifecycle-fixture");
  for (const name of ["worker.status", "worker.needs_input", "instruction.status"]) {
    const args = subscribe(name);
    expect(
      (
        await rpc(
          "events/unsubscribe",
          {
            name: args.name,
            arguments: args.arguments,
            delivery: { mode: "webhook", url },
          },
          mock.fetch,
        )
      ).result,
    ).toEqual({});
  }
});

it("emits one stall per progress timestamp on an owned lease, not on silence or duplicate samples", async () => {
  const mock = transport();
  expect(
    (await rpc("events/subscribe", subscribe("task.stalled"), mock.fetch)).result,
  ).toBeDefined();
  const request = { ...input, request_id: "stall-test" };
  const queued = await startOnMcp(env, request);
  const found = (await call(`${runner}${queued.key}/claim`, {}, "relay")).body.start;
  expect(found).toHaveProperty("lease_id");
  const zero = Date.now();
  const activity = {
    activity_text: "progress appeared",
    last_activity_at: new Date(zero).toISOString(),
  };
  let version = found.version;
  const report = async (quiet: boolean, bearer = "relay", patch: Record<string, unknown> = {}) => {
    const next = await call(
      `${runner}${queued.key}/report`,
      {
        status: "running",
        lease_id: found.lease_id,
        external_ref: { run_dir: "/tmp/quartetto-test" },
        version,
        activity,
        ...(quiet ? { progress_observation: "confirmed_idle" } : {}),
        ...patch,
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
    for (let i = 1; i < 20; i++) {
      vi.setSystemTime(zero + (30 * 60 + i * 30) * 1000);
      expect(await report(true)).toBe(200);
    }
    const beforeApproval = version;
    vi.setSystemTime(zero + 40 * 60_000);
    expect(
      await report(false, "relay", {
        status: "held",
        reason: "explicit approval",
        result: { state: "needs_input" },
      }),
    ).toBe(200);
    // A delayed observation reaching the threshold cannot overwrite the newer approval.
    expect(await report(true, "relay", { version: beforeApproval })).toBe(409);
    const row = await env.DB.prepare(
      `SELECT w.status, json_extract(w.result,'$.state') AS state,
       EXISTS(SELECT 1 FROM mcp_task_progress_samples p WHERE p.lease_id=w.lease_id) AS has_sample
       FROM worker_starts w WHERE w.lease_id=?`,
    )
      .bind(found.lease_id)
      .first();
    expect(row).toEqual({ status: "held", state: "needs_input", has_sample: 0 });
    expect(await stalled()).toBe(0);
    expect(wake).not.toHaveBeenCalled();
    const afterApproval = zero + 41 * 60_000;
    const firstSeen = () =>
      env.DB.prepare("SELECT first_seen FROM mcp_task_progress_samples WHERE lease_id=?")
        .bind(found.lease_id)
        .first("first_seen");
    vi.setSystemTime(afterApproval);
    expect(await report(true)).toBe(200);
    vi.setSystemTime(afterApproval + 45_000);
    expect(await report(true)).toBe(200);
    expect(await firstSeen()).toBe(afterApproval);
    const newWindow = afterApproval + 90_001;
    vi.setSystemTime(newWindow);
    expect(await report(true)).toBe(200);
    expect(await firstSeen()).toBe(newWindow); // one millisecond outside the allowance
    expect(await stalled()).toBe(0);
    for (let i = 1; i <= 22; i++) {
      vi.setSystemTime(newWindow + i * 30_000);
      if (i === 20) {
        // A different registered Runner cannot complete this lease's observation window.
        expect(await report(true, "other")).toBe(403);
        expect(await stalled()).toBe(0);
        expect(wake).not.toHaveBeenCalled();
      }
      const sentVersion = version;
      expect(await report(true)).toBe(200);
      if (i === 20) {
        expect(await stalled()).toBe(1);
        expect(wake).toHaveBeenCalledOnce();
        // The write already committed, but the Runner may have lost the HTTP response.
        vi.setSystemTime(newWindow + 605_000);
        expect(await report(true, "relay", { version: sentVersion })).toBe(409);
        expect(await stalled()).toBe(1);
        expect(wake).toHaveBeenCalledOnce();
        const observation = await env.DB.prepare(
          "SELECT first_seen,last_seen FROM mcp_task_progress_samples WHERE lease_id=?",
        )
          .bind(found.lease_id)
          .first();
        expect(observation).toEqual({
          first_seen: newWindow,
          last_seen: newWindow + 600_000,
        });
      }
    }
    expect(await stalled()).toBe(1);
    expect(wake).toHaveBeenCalledOnce();

    // Even a fresh ten-minute window for the same progress must not create a second event.
    const repeated = zero + 64 * 60_000;
    for (let i = 0; i <= 20; i++) {
      vi.setSystemTime(repeated + i * 30_000);
      expect(await report(true)).toBe(200);
    }
    expect(await stalled()).toBe(1);
    expect(wake).toHaveBeenCalledOnce();

    // A real progress update can start another stall on the same lease.
    const progressed = repeated + 21 * 30_000;
    vi.setSystemTime(progressed);
    activity.activity_text = "new progress appeared";
    activity.last_activity_at = new Date(progressed).toISOString();
    expect(await report(false)).toBe(200);
    for (let i = 1; i <= 21; i++) {
      vi.setSystemTime(progressed + i * 30_000);
      expect(await report(true)).toBe(200);
      if (i === 20) expect(await stalled()).toBe(1);
    }
    expect(await stalled()).toBe(2);
    expect(wake).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
    env.scheduleTaskEvent = undefined;
  }
  for (const [taskId, occurredAt] of wake.mock.calls)
    await deliverMcpEvents(env, mock.fetch, { taskId, occurredAt });
  const expected = [new Date(zero).toISOString(), activity.last_activity_at].map(
    (last_progress_at) =>
      expect.objectContaining({
        name: "task.stalled",
        data: {
          project_id: "quartetto",
          task_id: queued.task_id,
          lease_id: found.lease_id,
          last_progress_at,
        },
      }),
  );
  expect(mock.bodies).toEqual(expected);
  expect(mock.bodies[0]?.eventId).not.toBe(mock.bodies[1]?.eventId);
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
      expires_at: expiry(),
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
    const init = await rpc("initialize", {}, mock.fetch);
    expect(init.result).toMatchObject({
      instructions: expect.stringContaining("submit_worker_start"),
    });
    expect(init.result).not.toMatchObject({
      instructions: expect.stringContaining("get_worker_run"),
    });
    const list = await rpc("tools/list", {}, mock.fetch);
    expect(list.result.tools.find((tool) => tool.name === "submit_worker_start")).toMatchObject({
      annotations: { destructiveHint: true },
      inputSchema: {
        properties: {
          kind: { enum: ["codex"] },
          request_id: { pattern: "^[a-zA-Z0-9_-]{1,96}$" },
          goal: { minLength: 1, maxLength: 8000 },
          acceptance: { minItems: 1, maxItems: 20, items: { minLength: 1, maxLength: 1000 } },
        },
      },
    });
    expect(
      (await control("submit_worker_start", { ...request, project_id: "game" })).error?.code,
    ).toBe(-32001);
    expect((await control("submit_worker_start", { ...request, kind: "muse" })).error?.code).toBe(
      -32000,
    );
    const savedOwners = env.MCP_EVENTS_CLIENTS;
    await env.DB.prepare("UPDATE projects SET repo=? WHERE id='game'").bind("example/game").run();
    try {
      const mismatch = {
        ...request,
        request_id: "repo-mismatch",
        goal: "Work on https://github.com/example/game",
      };
      const hidden = (await control("submit_worker_start", mismatch)).error;
      expect(hidden).toMatchObject({ data: { code: "project_repo_mismatch" } });
      expect(hidden?.data).not.toHaveProperty("suggested_project_id");
      const entries = JSON.parse(savedOwners ?? "[]");
      entries[0].projects.push("game");
      env.MCP_EVENTS_CLIENTS = JSON.stringify(entries);
      expect((await control("submit_worker_start", mismatch)).error).toMatchObject({
        data: { code: "project_repo_mismatch", suggested_project_id: "game" },
      });
      const count = await env.DB.prepare(
        "SELECT count(*) n FROM external_start_inbox WHERE request_id=?",
      )
        .bind(mismatch.request_id)
        .first("n");
      expect(count).toBe(0);
    } finally {
      env.MCP_EVENTS_CLIENTS = savedOwners;
      await env.DB.prepare("UPDATE projects SET repo=NULL WHERE id='game'").run();
    }
    expect((await control("submit_worker_start", request)).result.structuredContent.status).toBe(
      "pending",
    );
    expect((await call("external/starts", request, alternateKey)).status).toBe(401);
    const branchRequest = { ...request, request_id: "with-branch", branch: "feat/feature-only" };
    expect(
      (await control("submit_worker_start", branchRequest)).result.structuredContent.status,
    ).toBe("pending");
    expect(
      (await control("submit_worker_start", { ...branchRequest, branch: "feat/different" })).error,
    ).toMatchObject({ data: { code: "already_exists" } });
    expect(
      (await control("submit_worker_start", { ...branchRequest, branch: "feat/../main" })).error
        ?.code,
    ).toBe(-32602);

    const count = await env.DB.prepare(
      "SELECT count(*) n FROM external_start_inbox WHERE client_id='app-start' AND request_id=?",
    )
      .bind(request.request_id)
      .first("n");
    expect(count).toBe(1);
    await call(`${runner}poll`, undefined, "relay");
    const admitted = await env.DB.prepare(
      `SELECT json_extract(input, '$.branch') AS branch FROM worker_starts
       WHERE request_id=?`,
    )
      .bind(await externalStartId("app-start", branchRequest.request_id))
      .first("branch");
    expect(admitted).toBe(branchRequest.branch);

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

async function loopNext(id: string) {
  const at = await env.DB.prepare("SELECT loop_next_at FROM mcp_event_subscriptions WHERE id=?")
    .bind(id)
    .first<number>("loop_next_at");
  if (at === null) throw new Error("Expected a scheduled tick");
  return at;
}

it("validates loop intervals and sends only to the subscribed destination", async () => {
  const a = transport();
  const b = transport({ target: second });
  const spec = (minutes: number, target = url) => ({
    ...subscribe("loop", "quartetto", target),
    arguments: { interval_minutes: minutes },
  });
  for (const value of [
    subscribe("loop"),
    { ...spec(1), name: "loop.tick" },
    spec(0),
    spec(1.5),
    spec(1441),
    {
      ...spec(1),
      name: "task.completed",
    },
  ]) {
    expect((await rpc("events/subscribe", value, a.fetch)).error?.code).toBe(-32602);
  }
  expect(
    (
      await rpc(
        "events/subscribe",
        { ...spec(1), arguments: { ...spec(1).arguments, project_id: "quartetto" } },
        a.fetch,
      )
    ).error?.code,
  ).toBe(-32602);
  const catalog = await rpc("events/list", {}, a.fetch);
  const loop = (
    catalog.result as unknown as { events: { name: string; inputSchema: unknown }[] }
  ).events.find((event) => event.name === "loop");
  expect(loop?.inputSchema).toEqual({
    type: "object",
    properties: {
      interval_minutes: { type: "integer", minimum: 1, maximum: 1440 },
    },
    required: ["interval_minutes"],
    additionalProperties: false,
  });
  expect((await rpc("events/subscribe", { ...spec(1), ttlMs: 15_000 }, a.fetch)).error?.code).toBe(
    -32001,
  );
  const now = Date.now();
  const first = (await rpc("events/subscribe", spec(1), a.fetch)).result.id;
  const other = (await rpc("events/subscribe", spec(2, second), b.fetch, foreign)).result.id;
  await rpc(
    "events/unsubscribe",
    { name: "loop", arguments: {}, delivery: { mode: "webhook", url } },
    a.fetch,
    foreign,
  );
  const at = await loopNext(first);
  expect(at).toBeGreaterThanOrEqual(now + 60_000);
  expect(await loopNext(other)).toBeGreaterThan(at);
  const time = vi.spyOn(Date, "now");
  try {
    time.mockReturnValue(at - 1);
    await deliverMcpEvents(env, a.fetch, "loop");
    expect(a.bodies).toHaveLength(0);
    // Subscription renewal doesn't push back the tick or duplicate it.
    expect((await rpc("events/subscribe", spec(1), a.fetch)).result.id).toBe(first);
    expect(await loopNext(first)).toBe(at);
    time.mockReturnValue(at);
    vi.stubGlobal("fetch", a.fetch);
    await Promise.all([
      scheduled({ cron: "* * * * *" }, env as never, { waitUntil: () => {} }),
      scheduled({ cron: "* * * * *" }, env as never, { waitUntil: () => {} }),
    ]);
    expect(a.bodies).toHaveLength(1);
    expect(a.bodies[0]).toMatchObject({
      name: "loop",
      data: { scheduled_for: new Date(at).toISOString() },
    });
    expect(a.bodies[0]?.data).toEqual({ scheduled_for: new Date(at).toISOString() });
    expect(await loopNext(first)).toBe(at + 60_000);
  } finally {
    vi.unstubAllGlobals();
    time.mockRestore();
    await env.DB.prepare("DELETE FROM mcp_event_subscriptions WHERE id IN (?,?)")
      .bind(first, other)
      .run();
  }
});

it("starts the first delivery when persisting a loop tick crosses a clock boundary", async () => {
  const mock = transport();
  const spec = { ...subscribe("loop"), arguments: { interval_minutes: 5 } };
  const sub = (await rpc("events/subscribe", spec, mock.fetch)).result.id;
  const before = Math.floor(Date.now() / 1000) * 1000 - 1;
  await env.DB.prepare("UPDATE mcp_event_subscriptions SET loop_next_at=? WHERE id=?")
    .bind(before, sub)
    .run();

  const realNow = Date.now;
  const clock = vi.spyOn(Date, "now").mockReturnValue(before);
  const db = env.DB;
  const crossesSecond = {
    ...env,
    DB: {
      batch: (stmts: D1PreparedStatement[]) => db.batch(stmts),
      prepare(query: string) {
        const stmt = db.prepare(query);
        if (!query.includes("SET loop_next_at=?-")) return stmt;
        return {
          bind(...values: Parameters<typeof stmt.bind>) {
            const bound = stmt.bind(...values);
            return {
              async run() {
                const result = await bound.run();
                clock.mockImplementation(realNow);
                return result;
              },
            };
          },
        };
      },
    } as Pick<typeof db, "prepare"> as typeof db,
  };
  try {
    await deliverMcpEvents(crossesSecond, mock.fetch, "loop");
    const record = await db
      .prepare("SELECT status,attempts FROM mcp_event_deliveries WHERE subscription_id=?")
      .bind(sub)
      .first();
    expect(record).toEqual({ status: "accepted", attempts: 1 });
    expect(mock.bodies).toHaveLength(1);
    expect(mock.bodies[0]).toMatchObject({
      data: { scheduled_for: new Date(before).toISOString() },
    });
  } finally {
    clock.mockRestore();
    await db.prepare("DELETE FROM mcp_event_subscriptions WHERE id=?").bind(sub).run();
  }
});

it("catches up once, retries the same event, and stops after unsubscribe", async () => {
  const a = transport({ eventStatuses: [503, 204, 204] });
  const spec = {
    ...subscribe("loop"),
    arguments: { interval_minutes: 5 },
  };
  const sub = (await rpc("events/subscribe", spec, a.fetch)).result.id;
  const at = await loopNext(sub);
  const time = vi.spyOn(Date, "now");
  try {
    const latest = at + 900_000;
    time.mockReturnValue(latest + 20_000);
    await deliverMcpEvents(env, a.fetch, "loop");
    expect(a.bodies).toHaveLength(1);
    expect(a.bodies[0]).toMatchObject({ data: { scheduled_for: new Date(latest).toISOString() } });
    time.mockReturnValue(latest + 80_000);
    await deliverMcpEvents(env, a.fetch, "loop");
    expect(a.bodies).toHaveLength(2);
    expect(a.bodies[1]).toEqual(a.bodies[0]);
    time.mockReturnValue(latest + 300_000);
    await deliverMcpEvents(env, a.fetch, "loop");
    expect(a.bodies).toHaveLength(3);
    expect(a.bodies[2]?.eventId).not.toBe(a.bodies[0]?.eventId);
    const stopped = await rpc(
      "events/unsubscribe",
      {
        name: spec.name,
        arguments: {},
        delivery: { mode: "webhook", url },
      },
      a.fetch,
    );
    expect(stopped.error).toBeUndefined();
    time.mockReturnValue(latest + 600_000);
    await deliverMcpEvents(env, a.fetch, "loop");
    expect(a.bodies).toHaveLength(3);
  } finally {
    time.mockRestore();
    await env.DB.prepare("DELETE FROM mcp_event_subscriptions WHERE id=?").bind(sub).run();
  }
});

it("404/410 が続いた購読だけを止め、成功で数え直し、再購読で復活する", async () => {
  const spec = { ...subscribe("loop"), arguments: { interval_minutes: 5 } };
  const statuses = [404, 404, 404, 404, 404, 204, 410, 410, 410, 410, 410, 410];
  const a = transport({ eventStatuses: statuses });
  const sub = (await rpc("events/subscribe", spec, a.fetch)).result.id;
  const exists = async () =>
    (await env.DB.prepare("SELECT id FROM mcp_event_subscriptions WHERE id=?")
      .bind(sub)
      .first()) !== null;
  const time = vi.spyOn(Date, "now");
  try {
    let at = await loopNext(sub);
    const tick = async () => {
      time.mockReturnValue(at);
      await deliverMcpEvents(env, a.fetch, "loop");
      at += 300_000;
    };
    // 5回までは止めず、成功で数え直す
    for (let i = 0; i < 6; i++) await tick();
    expect(a.bodies).toHaveLength(6);
    expect(await exists()).toBe(true);
    // 成功の後の410が6回続くと止まり、次の起床を作らない
    for (let i = 0; i < 6; i++) await tick();
    expect(a.bodies).toHaveLength(12);
    expect(await exists()).toBe(false);
    await tick();
    expect(a.bodies).toHaveLength(12);
    const record = await env.DB.prepare(
      "SELECT payload FROM events WHERE type='mcp.subscription_stopped' ORDER BY seq DESC LIMIT 1",
    ).first<{ payload: string }>();
    expect(JSON.parse(record?.payload ?? "{}")).toMatchObject({
      subscription_id: sub,
      event_name: "loop.tick",
      response_code: 410,
      consecutive_gone_responses: 6,
    });
    // 購読し直せば普通に復活する
    const revived = transport();
    expect((await rpc("events/subscribe", spec, revived.fetch)).result.id).toBe(sub);
    at = await loopNext(sub);
    time.mockReturnValue(at);
    await deliverMcpEvents(env, revived.fetch, "loop");
    expect(revived.bodies).toHaveLength(1);
  } finally {
    time.mockRestore();
    await env.DB.prepare("DELETE FROM mcp_event_subscriptions WHERE id=?").bind(sub).run();
  }
});

it("5xx が続いても購読は止めない", async () => {
  const spec = { ...subscribe("loop"), arguments: { interval_minutes: 5 } };
  const a = transport({ eventStatuses: Array(40).fill(503) });
  const sub = (await rpc("events/subscribe", spec, a.fetch)).result.id;
  const time = vi.spyOn(Date, "now");
  try {
    let at = await loopNext(sub);
    for (let i = 0; i < 8; i++) {
      time.mockReturnValue(at);
      await deliverMcpEvents(env, a.fetch, "loop");
      at += 300_000;
    }
    expect(a.bodies.length).toBeGreaterThanOrEqual(6);
    expect(
      await env.DB.prepare("SELECT id FROM mcp_event_subscriptions WHERE id=?").bind(sub).first(),
    ).not.toBeNull();
  } finally {
    time.mockRestore();
    await env.DB.prepare("DELETE FROM mcp_event_subscriptions WHERE id=?").bind(sub).run();
  }
});

it("tools-only clients can manage verified wake subscriptions without seeing or choosing receiver credentials", async () => {
  const mock = transport({ target: second });
  const previous = env.MCP_EVENTS_CLIENTS;
  const clients = JSON.parse(owners);
  clients[0].wake_webhook = { url: second, secret: `whsec_${verificationKey}` };
  env.MCP_EVENTS_CLIENTS = JSON.stringify(clients);
  const callTool = (name: string, args: object = {}, bearer = token) =>
    rpc("tools/call", { name, arguments: args }, mock.fetch, bearer);
  try {
    const catalog = await rpc("tools/list", {}, mock.fetch);
    expect(catalog.result.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["subscribe_event", "unsubscribe_event", "list_event_subscriptions"]),
    );
    expect(JSON.stringify(catalog)).not.toContain(verificationKey);
    expect(
      (await callTool("subscribe_event", { name: "loop", interval_minutes: 1 }, foreign)).error
        ?.code,
    ).toBe(-32001);
    expect(
      (await callTool("subscribe_event", { name: "task.stalled", project_id: "game" })).error?.code,
    ).toBe(-32001);
    expect(
      (await callTool("subscribe_event", { name: "loop", interval_minutes: 1, url })).error?.code,
    ).toBe(-32602);
    for (const args of [
      { name: "loop", interval_minutes: 2 },
      { name: "task.stalled", project_id: "quartetto" },
    ]) {
      const created = await callTool("subscribe_event", args);
      const sub = created.result.structuredContent as unknown as { id: string };
      expect(sub.id).toMatch(/^sub_/);
      expect((await callTool("subscribe_event", args)).result.structuredContent).toMatchObject({
        id: sub.id,
      });
      const list = await callTool("list_event_subscriptions");
      expect(list.result.structuredContent).toMatchObject({
        subscriptions: expect.arrayContaining([expect.objectContaining({ ...args, id: sub.id })]),
      });
      expect(JSON.stringify(list)).not.toContain(second);
      expect(
        (await callTool("unsubscribe_event", { subscription_id: sub.id })).result.structuredContent,
      ).toMatchObject({ active: false });
      expect(JSON.stringify((await callTool("list_event_subscriptions")).result)).not.toContain(
        sub.id,
      );
    }
    expect(mock.checks).toBe(2);
  } finally {
    env.MCP_EVENTS_CLIENTS = previous;
  }
});

it("期限の切れた購読の配送は pending のまま残さず failed にする", async () => {
  const mock = transport();
  const sub = (await rpc("events/subscribe", subscribe("task.completed"), mock.fetch)).result.id;
  const at = new Date().toISOString();
  try {
    await env.DB.prepare(
      "INSERT INTO mcp_task_events(id,event_name,project_id,task_id,occurred_at) VALUES ('expired-sub-event','task.completed','quartetto','task-x',?)",
    )
      .bind(at)
      .run();
    await env.DB.prepare("UPDATE mcp_event_subscriptions SET expires_at=? WHERE id=?")
      .bind(Date.now() - 1000, sub)
      .run();
    await deliverMcpEvents(env, mock.fetch, { taskId: "task-x", occurredAt: at });
    expect(mock.bodies).toHaveLength(0);
    expect(
      await env.DB.prepare(
        "SELECT status FROM mcp_event_deliveries WHERE event_id='expired-sub-event'",
      ).first("status"),
    ).toBe("failed");
  } finally {
    await env.DB.prepare("DELETE FROM mcp_task_events WHERE id='expired-sub-event'").run();
    await env.DB.prepare("DELETE FROM mcp_event_subscriptions WHERE id=?").bind(sub).run();
  }
});
