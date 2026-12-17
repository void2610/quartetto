import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { queryPlan, recordReads } from "./read-cost.js";
import { env } from "./runner-fixture.js";

const app = createApp();
const origin = "https://hub.example.com";
const issuer = "https://read-fixture.cloudflareaccess.com";
const email = "owner@example.com";
const mainAudience = "a".repeat(64);
const readAudience = "b".repeat(64);
const fixtureTime = "2026-12-17T06:00:00.000Z";
const readConfig = {
  issuer,
  audience: readAudience,
  resource: `${origin}/mcp-read`,
  subjects: [{ sub: email, projects: ["quartetto"] }],
};
const keys = await generateKeyPair("RS256");
const jwk = await exportJWK(keys.publicKey);
const time = Math.floor(Date.now() / 1000);
const jwt = (aud = readAudience, patch = {}) =>
  new SignJWT({
    iss: issuer,
    exp: time + 300,
    iat: time,
    aud,
    sub: "owner",
    email,
    type: "app",
    ...patch,
  })
    .setProtectedHeader({ alg: "RS256", kid: "fixture" })
    .sign(keys.privateKey);

const configuration = () => ({
  ...env,
  MCP_ENABLED: "1",
  MCP_READ_OAUTH: JSON.stringify(readConfig),
  MCP_EVENTS_OAUTH: JSON.stringify({
    mode: "access",
    issuer,
    audience: mainAudience,
    resource: `${origin}/mcp`,
    subjects: [{ sub: email, projects: ["quartetto", "game"], task_write_projects: ["game"] }],
  }),
  MCP_EVENTS_ENCRYPTION_KEY: Buffer.alloc(32, 12).toString("base64"),
  MCP_WEBHOOK_ORIGINS: '["https://callbacks.example.com"]',
});

beforeAll(async () => {
  vi.stubGlobal("fetch", async (target: unknown) => {
    expect(String(target)).toBe(`${issuer}/cdn-cgi/access/certs`);
    return Response.json({ keys: [{ ...jwk, alg: "RS256", kid: "fixture", use: "sig" }] });
  });
  await env.DB.batch([
    ...[
      ["task_open", "quartetto", "done"],
      ["task_empty", "quartetto", "done"],
      ["task_other", "game", "in_progress"],
    ].map(([task, project, status]) =>
      env.DB.prepare(
        "INSERT INTO tasks (id,project_id,title,status,notes,data,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
      ).bind(
        task,
        project,
        "DO_NOT_LEAK_TITLE",
        status,
        "DO_NOT_LEAK_NOTES",
        "{}",
        fixtureTime,
        fixtureTime,
      ),
    ),
    ...[
      ["artifact-a", "task_open", "doc"],
      ["artifact-b", "task_open", "doc"],
      ["artifact-c", "task_open", "commit"],
      ["artifact-d", "task_other", "image"],
      ["artifact-e", "task_open", "https://private.example.com/secret-kind"],
      ["artifact-f", "task_open", "verify_check"],
    ].map(([id, task, kind]) =>
      env.DB.prepare(
        "INSERT INTO artifacts (id,task_id,kind,ref,state,data,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
      ).bind(
        id,
        task,
        kind,
        `https://private.example.com/${id}`,
        "DO_NOT_LEAK_STATE",
        "{}",
        fixtureTime,
        fixtureTime,
      ),
    ),
  ]);
});
afterAll(() => vi.unstubAllGlobals());

type Result = {
  result?: {
    capabilities?: object;
    structuredContent?: object;
    isError?: boolean;
    tools?: { name: string; annotations: { readOnlyHint: boolean } }[];
  };
  error?: { code: number };
};

async function invoke(
  headers: HeadersInit,
  method: string,
  params?: object,
  options: { url?: string; config?: Env; notification?: boolean; httpMethod?: string } = {},
) {
  const httpMethod = options.httpMethod ?? "POST";
  const response = await app.request(
    options.url ?? readConfig.resource,
    {
      method: httpMethod,
      headers,
      body:
        httpMethod === "POST"
          ? JSON.stringify({
              jsonrpc: "2.0",
              ...(!options.notification ? { id: 1 } : {}),
              method,
              params,
            })
          : undefined,
    },
    options.config ?? configuration(),
  );
  const raw = await response.text();
  expect(raw).not.toMatch(/DO_NOT_LEAK|private\.example|artifact-[a-f]/);
  return {
    response,
    body: (raw && response.headers.get("content-type")?.includes("json")
      ? JSON.parse(raw)
      : {}) as Result,
  };
}

const access = (assertion: string) => ({ "Cf-Access-Jwt-Assertion": assertion });

it("uses only the exact resource and a separate Access audience; rejects direct bearer and forged identity headers", async () => {
  expect((await invoke({}, "tools/list")).response.status).toBe(401);
  expect(
    (
      await invoke(
        { Authorization: `Bearer ${await jwt()}`, "Cf-Access-Authenticated-User-Email": email },
        "tools/list",
      )
    ).response.status,
  ).toBe(401);
  for (const token of [
    await jwt(mainAudience),
    await jwt(readAudience, { email: "someone@example.com" }),
    await jwt(readAudience, { type: "service" }),
    await jwt(readAudience, { iss: "https://other.cloudflareaccess.com" }),
    await jwt(readAudience, { exp: time - 1 }),
  ])
    expect((await invoke(access(token), "tools/list")).response.status).toBe(401);
  const accepted = access(await jwt());
  expect(
    (await invoke(accepted, "tools/list", undefined, { url: "https://other.example.com/mcp-read" }))
      .response.status,
  ).toBe(404);
  expect(
    (await invoke(accepted, "tools/list", undefined, { url: `${readConfig.resource}?other=1` }))
      .response.status,
  ).toBe(404);
  expect(
    (
      await invoke(accepted, "tools/list", undefined, {
        config: { ...configuration(), MCP_READ_OAUTH: undefined },
      })
    ).response.status,
  ).toBe(404);
  expect(
    (
      await invoke(access(await jwt(mainAudience)), "tools/list", undefined, {
        config: {
          ...configuration(),
          MCP_READ_OAUTH: JSON.stringify({ ...readConfig, audience: mainAudience }),
        },
      })
    ).response.status,
  ).toBe(404);
  expect(
    (
      await invoke(accepted, "tools/list", undefined, {
        config: {
          ...configuration(),
          MCP_READ_OAUTH: JSON.stringify({
            ...readConfig,
            subjects: [{ ...readConfig.subjects[0], task_write_projects: ["quartetto"] }],
          }),
        },
      })
    ).response.status,
  ).toBe(404);
  expect(
    (await invoke({ ...accepted, Origin: "https://unknown.example.com" }, "tools/list")).response
      .status,
  ).toBe(403);
  expect((await invoke(accepted, "", undefined, { httpMethod: "GET" })).response.status).toBe(405);
  expect((await invoke(accepted, "", undefined, { httpMethod: "DELETE" })).response.status).toBe(
    405,
  );
});

it("isolates the two read tools, rejects all other operations, leaves the existing endpoint unchanged", async () => {
  const headers = access(await jwt());
  const init = await invoke(headers, "initialize", { protocolVersion: "2025-06-18" });
  expect(init.body.result?.capabilities).toEqual({ tools: {} });
  const list = await invoke(headers, "tools/list");
  expect(list.response.headers.get("cache-control")).toBe("no-store");
  expect(list.body.result?.tools?.map((x) => [x.name, x.annotations.readOnlyHint])).toEqual([
    ["get_task_status", true],
    ["list_task_artifacts", true],
  ]);
  for (const method of ["events/list", "events/subscribe", "events/unsubscribe", "server/discover"])
    expect((await invoke(headers, method)).body.error?.code).toBe(-32601);
  for (const name of [
    "list_projects",
    "list_agenda",
    "get_task",
    "add_task",
    "submit_worker_start",
    "queue_worker_instruction",
    "cancel_worker_run",
  ])
    expect(
      (
        await invoke(headers, "tools/call", {
          name,
          arguments: { project_id: "quartetto", task_id: "task_open" },
        })
      ).body.error?.code,
    ).toBe(-32602);
  expect(
    (await invoke(headers, "events/subscribe", {}, { notification: true })).response.status,
  ).toBe(202);
  expect(await env.DB.prepare("SELECT count(*) AS n FROM mcp_event_subscriptions").first("n")).toBe(
    0,
  );
  const url = `${origin}/mcp`;
  expect((await invoke(headers, "tools/list", {}, { url })).response.status).toBe(401);
  const main = await invoke(access(await jwt(mainAudience)), "tools/list", {}, { url });
  expect(main.body.result?.tools?.map(({ name }) => name)).toEqual(
    expect.arrayContaining(["list_tasks", "get_task_status", "list_task_artifacts"]),
  );
  expect(
    (await invoke(access(await jwt(mainAudience)), "initialize", {}, { url })).body.result
      ?.capabilities,
  ).toEqual({ tools: {}, events: {} });
});

it("returns only task status and distinct artifact kinds, without revealing existence in another project", async () => {
  const headers = access(await jwt());
  const call = (name: string, project_id: string, task_id: string, extra = {}) =>
    invoke(headers, "tools/call", { name, arguments: { project_id, task_id, ...extra } });
  const status = await call("get_task_status", "quartetto", "task_open");
  expect(status.body.result?.structuredContent).toEqual({
    project_id: "quartetto",
    task_id: "task_open",
    status: "done",
  });
  const artifacts = await call("list_task_artifacts", "quartetto", "task_open");
  expect(artifacts.body.result?.structuredContent).toEqual({
    project_id: "quartetto",
    task_id: "task_open",
    kinds: ["commit", "doc"],
  });
  expect((await call("get_task_status", "game", "task_other")).body.error?.code).toBe(-32001);
  expect((await call("list_task_artifacts", "game", "task_other")).body.error?.code).toBe(-32001);
  expect((await call("list_task_artifacts", "quartetto", "task_other")).body).toEqual(
    (await call("list_task_artifacts", "quartetto", "unknown")).body,
  );
  expect(
    (await call("list_task_artifacts", "quartetto", "task_empty")).body.result?.structuredContent,
  ).toEqual({ project_id: "quartetto", task_id: "task_empty", kinds: [] });
  expect((await call("get_task_status", "not-authorized", "task_other")).body.error?.code).toBe(
    -32001,
  );
  expect((await call("get_task_status", "quartetto", "task_other")).body).toEqual(
    (await call("get_task_status", "quartetto", "unknown")).body,
  );
  expect(
    (await call("list_task_artifacts", "quartetto", "task_open", { include_url: true })).body.error
      ?.code,
  ).toBe(-32602);
});

it("scopes D1 queries to the requested task through indices and does not query unauthorized projects", async () => {
  const headers = access(await jwt());
  await env.DB.batch(
    Array.from({ length: 40 }, (_, index) =>
      env.DB.prepare(
        "INSERT INTO artifacts(id,task_id,kind,ref,created_at,updated_at) VALUES (?, 'task_other', 'image', ?, ?, ?)",
      ).bind(`other-${index}`, `other-reference-${index}`, fixtureTime, fixtureTime),
    ),
  );
  const db = recordReads(env.DB);
  const config = { ...configuration(), DB: db.db };
  const call = (project_id: string, task_id: string) =>
    invoke(
      headers,
      "tools/call",
      {
        name: "list_task_artifacts",
        arguments: { project_id, task_id },
      },
      { config },
    );
  await call("game", "task_other");
  expect(db.records).toEqual([]);
  await call("quartetto", "task_open");
  expect(db.records).toHaveLength(2);
  const plans = await Promise.all(
    db.records.map(({ sql, binds }) => queryPlan(env.DB, sql, binds)),
  );
  expect(plans[0]).toContain("SEARCH projects USING");
  expect(plans[1]).toContain("SEARCH t USING");
  expect(plans[1]).toContain("SEARCH a USING INDEX artifacts_task");
  expect(db.records[0]?.rowsRead).toBe(1);
  expect(db.records[1]?.rowsRead).toBeLessThanOrEqual(12);
});
