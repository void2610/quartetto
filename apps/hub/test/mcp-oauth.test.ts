import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { mcpRpc } from "../src/mcp-events.js";
import { env } from "./runner-fixture.js";

const app = createApp();
const resource = "https://hub.example.com/mcp";
const issuer = "https://identity.example.net";
const jwks = "https://identity-keys.example.org/keys";
const path = "/.well-known/oauth-protected-resource/mcp";

it("publishes protected resource discovery and only accepts managed-provider JWTs bound to this resource, subject, and project scope", async () => {
  const pair = await generateKeyPair("ES256");
  const outsider = await generateKeyPair("ES256");
  const config = {
    resource,
    issuer,
    jwks_uri: jwks,
    subjects: [
      {
        sub: "person-a",
        console_tools: ["console_summary"],
        projects: ["quartetto", "game"],
        start_client_id: "separate",
        run_permissions: ["read", "instruct"],
        task_write_projects: ["quartetto"],
      },
      { sub: "person-b", projects: ["quartetto"] },
    ],
  };
  const secured = {
    ...env,
    MCP_ENABLED: "1",
    MCP_EVENTS_ENCRYPTION_KEY: Buffer.alloc(32, 11).toString("base64"),
    MCP_WEBHOOK_ORIGINS: '["https://callbacks.example.com"]',
    MCP_EVENTS_OAUTH: JSON.stringify(config),
  };
  const claims = {
    iss: issuer,
    sub: "person-a",
    aud: resource,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 300,
    scope: "quartetto:read quartetto:project:quartetto",
  };
  const signer = (patch = {}, signingKey = pair.privateKey) =>
    new SignJWT({ ...claims, ...patch })
      .setProtectedHeader({ alg: "ES256", kid: "example-key", typ: "at+jwt" })
      .sign(signingKey);
  const publicKey = await exportJWK(pair.publicKey);
  const publicFetch = vi.fn(async (uri: unknown) => {
    expect(String(uri)).toBe(jwks);
    return Response.json({
      keys: [{ ...publicKey, alg: "ES256", kid: "example-key", use: "sig" }],
    });
  });
  vi.stubGlobal("fetch", publicFetch);
  try {
    const discovery = await app.request(`https://hub.example.com${path}`, {}, secured);
    expect(await discovery.json()).toEqual({
      resource,
      authorization_servers: [issuer],
      bearer_methods_supported: ["header"],
      scopes_supported: [
        "quartetto:read",
        "quartetto:console",
        "quartetto:start",
        "quartetto:task-write",
        "quartetto:start:existing-task",
        "quartetto:review:read",
        "quartetto:run:read",
        "quartetto:run:instruct",
        "quartetto:run:control",
        "quartetto:run:reuse",
      ],
    });
    const makeRequest = (bearer: string | undefined, method = "events/list", params?: unknown) =>
      new Request(resource, {
        method: "POST",
        headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
    const invoke = (bearer: string | undefined, method?: string, params?: unknown) =>
      app.fetch(makeRequest(bearer, method, params), secured);
    const noToken = await invoke(undefined);
    expect(noToken.status).toBe(401);
    expect(noToken.headers.get("WWW-Authenticate")).toContain(
      `resource_metadata="https://hub.example.com${path}"`,
    );
    const invalid = [
      await signer({ aud: "https://another.example.test/mcp" }),
      await signer({ iss: "https://another.example.test/" }),
      await signer({ exp: claims.iat - 20 }),
      await signer({ nbf: claims.iat + 60 }),
      await signer({ sub: "unregistered" }),
      await signer({ scope: "quartetto:read quartetto:project:other" }),
      await signer({ scope: "quartetto:start quartetto:project:quartetto" }),
      await signer({}, outsider.privateKey),
      "a".repeat(43),
    ];
    for (const token of invalid) expect((await invoke(token)).status).toBe(401);
    const good = await signer();
    expect((await invoke(good)).status).toBe(200);
    const subscription = {
      name: "task.completed",
      arguments: { project_id: "quartetto" },
      delivery: {
        mode: "webhook",
        url: "https://callbacks.example.com/events/oauth-fixture",
        secret: `whsec_${Buffer.alloc(32, 13).toString("base64")}`,
      },
    };
    const code = async (r: Response) =>
      ((await r.json()) as { error: { code: number } }).error.code;
    expect(
      await code(
        await invoke(good, "events/subscribe", {
          ...subscription,
          arguments: { project_id: "game" },
        }),
      ),
    ).toBe(-32001);
    const response = await mcpRpc(
      makeRequest(good, "events/subscribe", subscription),
      secured,
      (async (_url, init) =>
        Response.json({ challenge: JSON.parse(String(init?.body)).challenge })) as typeof fetch,
    );
    const registered = (
      (await response.json()) as { result: { id: string; refreshBefore: string } }
    ).result;
    expect(registered.id).toMatch(/^sub_/);
    expect(Date.parse(registered.refreshBefore)).toBe(claims.exp * 1000);
    const tools = async (jwt: string) =>
      (
        (await (await invoke(jwt, "tools/list")).json()) as {
          result: { tools: { name: string }[] };
        }
      ).result.tools.map((tool) => tool.name);
    secured.EXTERNAL_START_CLIENTS = JSON.stringify([
      {
        id: "separate",
        token_sha256: "a".repeat(64),
        projects: ["quartetto"],
        kinds: ["codex"],
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    ]);
    expect(await tools(good)).not.toContain("submit_worker_start");
    expect(await tools(good)).not.toContain("console_summary");
    expect(await tools(await signer({ scope: `${claims.scope} quartetto:console` }))).toContain(
      "console_summary",
    );
    expect(
      await tools(await signer({ sub: "person-b", scope: `${claims.scope} quartetto:console` })),
    ).not.toContain("console_summary");
    const writableScope = `${claims.scope} quartetto:start`;
    expect(await tools(await signer({ scope: writableScope }))).toContain("submit_worker_start");
    expect(await tools(await signer({ sub: "person-b", scope: writableScope }))).not.toContain(
      "submit_worker_start",
    );
    expect(await tools(good)).not.toContain("get_worker_run");
    const runScope = `${claims.scope} quartetto:run:read quartetto:run:control`;
    const runTools = await tools(await signer({ scope: runScope }));
    expect(runTools).toContain("get_worker_run");
    expect(runTools).not.toContain("control_worker_run");
    expect(runTools).not.toContain("queue_worker_instruction");
    expect(runTools).not.toContain("submit_worker_start");
    expect(await tools(good)).not.toContain("create_task");
    const taskScope = `${claims.scope} quartetto:task-write`;
    expect(await tools(await signer({ scope: taskScope }))).toContain("create_task");
    expect(await tools(await signer({ sub: "person-b", scope: taskScope }))).not.toContain(
      "create_task",
    );
    const gameWrite = "quartetto:read quartetto:project:game quartetto:task-write";
    expect(await tools(await signer({ scope: gameWrite }))).not.toContain("create_task");
    expect(publicFetch).toHaveBeenCalledOnce();
    expect(
      (await app.fetch(makeRequest(good), { ...secured, MCP_EVENTS_CLIENTS: "[]" })).status,
    ).toBe(404);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("validates the managed Access application and rejects wrong identities, audiences, and raw keys", async () => {
  const pair = await generateKeyPair("RS256");
  const now = Math.floor(Date.now() / 1000);
  const edge = "https://example-team.cloudflareaccess.com";
  const owner = "owner@example.com";
  const audience = "a".repeat(64);
  const secured = {
    ...env,
    MCP_ENABLED: "1",
    MCP_EVENTS_OAUTH: JSON.stringify({
      mode: "access",
      issuer: edge,
      resource,
      audience,
      subjects: [{ sub: owner, projects: ["quartetto"] }],
    }),
  };
  const auth = (patch: object = {}) =>
    new SignJWT({
      iss: edge,
      aud: [audience],
      type: "app",
      sub: "test-identity",
      email: owner,
      iat: now,
      exp: now + 900,
      ...patch,
    })
      .setProtectedHeader({ alg: "RS256", kid: "edge-test" })
      .sign(pair.privateKey);
  const publicKey = await exportJWK(pair.publicKey);
  vi.stubGlobal("fetch", async (url: unknown) => {
    expect(String(url)).toBe(`${edge}/cdn-cgi/access/certs`);
    return Response.json({ keys: [{ ...publicKey, alg: "RS256", kid: "edge-test", use: "sig" }] });
  });
  const request = (jwt?: string, url = resource) =>
    new Request(url, {
      method: "POST",
      headers: jwt
        ? { "Cf-Access-Jwt-Assertion": jwt }
        : { Authorization: `Bearer ${"x".repeat(43)}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_projects", arguments: {} },
      }),
    });
  try {
    for (const bad of [
      undefined,
      await auth({ aud: ["b".repeat(64)] }),
      await auth({ email: "other@example.com" }),
      await auth({ type: "service" }),
      await auth({ exp: now - 60 }),
      await auth({ iat: now + 60 }),
    ])
      expect((await mcpRpc(request(bad), secured)).status).toBe(401);
    const good = await auth();
    expect((await mcpRpc(request(good, "https://other.example.com/mcp"), secured)).status).toBe(
      404,
    );
    expect((await mcpRpc(request(good), { ...secured, MCP_EVENTS_CLIENTS: "[]" })).status).toBe(
      404,
    );
    // A Managed OAuth grant can outlive the Hub’s separate issuer-mode one-hour limit.
    const stillValid = await auth({ iat: now - 2 * 3600 });
    const response = await mcpRpc(request(good), secured);
    expect(response.status).toBe(200);
    expect((await mcpRpc(request(stillValid), secured)).status).toBe(200);
    const body = (await response.json()) as {
      result: { structuredContent: { projects: { project_id: string }[] } };
    };
    expect(body.result.structuredContent.projects.map((project) => project.project_id)).toEqual([
      "quartetto",
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("enables ordinary operations for only the chosen Access owner and project, without any REST key", async () => {
  const keys = await generateKeyPair("RS256");
  const publicKey = await exportJWK(keys.publicKey);
  const edge = "https://test.cloudflareaccess.com";
  const accessAudience = "d".repeat(64);
  const owner = "owner@example.test";
  const viewer = "viewer@example.test";
  const expires = new Date(Date.now() + 900_000).toISOString();
  const secured = {
    ...env,
    MCP_ENABLED: "1",
    MCP_EVENTS_OAUTH: JSON.stringify({
      mode: "access",
      issuer: edge,
      audience: accessAudience,
      resource,
      subjects: [
        { sub: owner, projects: ["quartetto", "game"] },
        { sub: viewer, projects: ["quartetto"] },
      ],
    }),
    MCP_ACCESS_OPERATOR: JSON.stringify({
      sub: owner,
      projects: ["quartetto", "ungranted"],
      kinds: ["codex"],
      expires_at: expires,
    }),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        keys: [{ ...publicKey, alg: "RS256", kid: "operator-key", use: "sig" }],
      }),
    ),
  );
  const mint = async (email: string) =>
    await new SignJWT({ email, type: "app" })
      .setProtectedHeader({ alg: "RS256", kid: "operator-key" })
      .setIssuer(edge)
      .setAudience(accessAudience)
      .setSubject("actor")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(keys.privateKey);
  const rpc = async (jwt: string, method: string, params?: unknown, bindings = secured) => {
    const response = await app.fetch(
      new Request(resource, {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": jwt, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      bindings,
    );
    expect(response.status).toBe(200);
    return (await response.json()) as {
      result?: { tools?: { name: string }[]; structuredContent: Record<string, unknown> };
      error?: { code: number };
    };
  };
  try {
    const jwt = await mint(owner);
    const base = await rpc(jwt, "tools/list", undefined, { ...secured, MCP_ACCESS_OPERATOR: "" });
    expect(base.result?.tools?.map((tool) => tool.name)).not.toContain("submit_worker_start");
    const catalog = (await rpc(jwt, "tools/list")).result?.tools?.map((tool) => tool.name);
    expect(catalog).toEqual(
      expect.arrayContaining([
        "submit_worker_start",
        "submit_worker_start_for_task",
        "queue_worker_instruction",
        "control_worker_run",
        "create_task",
        "get_pr_check_status",
      ]),
    );
    const restricted = await rpc(await mint(viewer), "tools/list");
    expect(restricted.result?.tools?.map((tool) => tool.name)).not.toContain("submit_worker_start");
    const withConsole = {
      ...secured,
      MCP_ACCESS_CONSOLE: JSON.stringify({ sub: owner, console_tools: ["console_hosts"] }),
    };
    const consoleNames = async (token: string, bindings: typeof secured) =>
      (await rpc(token, "tools/list", undefined, bindings)).result?.tools
        ?.map((tool) => tool.name)
        .filter((name) => name.startsWith("console_"));
    const useConsole = (token: string, name: string) =>
      rpc(token, "tools/call", { name, arguments: {} }, withConsole);
    expect(await consoleNames(jwt, secured)).toEqual([]);
    expect(await consoleNames(jwt, withConsole)).toEqual(["console_hosts"]);
    expect(await consoleNames(await mint(viewer), withConsole)).toEqual([]);
    expect(
      await consoleNames(jwt, { ...withConsole, MCP_ACCESS_CONSOLE: "{" } as typeof secured),
    ).toEqual([]);
    expect((await useConsole(jwt, "console_hosts")).error).toBeUndefined();
    expect((await useConsole(jwt, "console_tasks")).error).toBeDefined();
    expect((await useConsole(await mint(viewer), "console_hosts")).error).toBeDefined();
    const submit = (project_id: string) =>
      rpc(jwt, "tools/call", {
        name: "submit_worker_start",
        arguments: {
          project_id,
          request_id: "operator-proof",
          kind: "codex",
          goal: "Inert fixture",
          acceptance: ["No writes"],
        },
      });
    expect((await submit("game")).error?.code).toBe(-32000);
    expect((await submit("ungranted")).error?.code).toBe(-32001);
    expect((await submit("quartetto")).result?.structuredContent.status).toBe("pending");
    expect((await submit("quartetto")).result?.structuredContent.status).toBe("pending");
    const records = await secured.DB.prepare(
      "SELECT client_id, request_id FROM external_start_inbox WHERE request_id=?",
    )
      .bind("operator-proof")
      .all();
    expect(records.results).toEqual([
      { client_id: "mcp-access-operator", request_id: "operator-proof" },
    ]);
    const expired = await rpc(jwt, "tools/list", undefined, {
      ...secured,
      MCP_ACCESS_OPERATOR: JSON.stringify({
        ...JSON.parse(secured.MCP_ACCESS_OPERATOR),
        expires_at: "2026-01-01T00:00:00Z",
      }),
    });
    expect(expired.result?.tools?.map((tool) => tool.name)).not.toContain("submit_worker_start");
    const http = await app.request(
      "https://hub.example.com/v1/external/starts",
      {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": jwt },
        body: "{}",
      },
      secured,
    );
    expect(http.status).toBe(401);
  } finally {
    vi.unstubAllGlobals();
  }
});
