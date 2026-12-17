import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { mcpRpc } from "../src/mcp-events.js";
import { env } from "./runner-fixture.js";

const app = createApp();
const resource = "https://hub.example.test/mcp";
const issuer = "https://identity.example.test/";
const jwks = new URL("keys", issuer).href;
const path = "/.well-known/oauth-protected-resource/mcp";

it("publishes protected resource discovery and only accepts managed-provider JWTs bound to this resource, subject, and project scope", async () => {
  const pair = await generateKeyPair("ES256");
  const outsider = await generateKeyPair("ES256");
  const config = {
    resource,
    issuer,
    jwks_uri: jwks,
    subjects: [
      { sub: "person-a", projects: ["quartetto", "game"], start_client_id: "separate" },
      { sub: "person-b", projects: ["quartetto"] },
    ],
  };
  const secured = {
    ...env,
    MCP_EVENTS_ENCRYPTION_KEY: Buffer.alloc(32, 11).toString("base64"),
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
    const discovery = await app.request(`https://hub.example.test${path}`, {}, secured);
    expect(await discovery.json()).toEqual({
      resource,
      authorization_servers: [issuer],
      bearer_methods_supported: ["header"],
      scopes_supported: ["quartetto:read", "quartetto:start"],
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
      `resource_metadata="https://hub.example.test${path}"`,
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
        url: "https://connectors.api.openai.com/events/oauth-fixture",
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
    const writableScope = `${claims.scope} quartetto:start`;
    expect(await tools(await signer({ scope: writableScope }))).toContain("submit_worker_start");
    expect(await tools(await signer({ sub: "person-b", scope: writableScope }))).not.toContain(
      "submit_worker_start",
    );
    expect(publicFetch).toHaveBeenCalledOnce();
    expect(
      (await app.fetch(makeRequest(good), { ...secured, MCP_EVENTS_CLIENTS: "[]" })).status,
    ).toBe(404);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("the staging mode only accepts resource-bound credentials validated by its service binding", async () => {
  const cfg = {
    mode: "bound_staging",
    issuer: new URL(issuer).origin,
    resource,
    subjects: [{ sub: "123456", projects: ["oauth-sandbox"] }],
  };
  const baseline = {
    userId: "123456",
    audience: resource,
    expiresAt: Math.floor(Date.now() / 1000) + 300,
    scope: ["quartetto:read", "quartetto:project:oauth-sandbox"],
  };
  const verifyThroughBinding = vi.fn(
    async (_resource: string, _token: string): Promise<unknown> => baseline,
  );
  const secured = {
    ...env,
    MCP_EVENTS_ENCRYPTION_KEY: Buffer.alloc(32, 17).toString("base64"),
    MCP_EVENTS_OAUTH: JSON.stringify(cfg),
    MCP_OAUTH_AUTHORITY: {
      validateToken: verifyThroughBinding,
      allowsUser: vi.fn(async () => true),
    },
  };
  const request = (credential?: string) =>
    new Request(resource, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      headers: {
        "X-Quartetto-User": "123456",
        "X-Quartetto-Scope": "quartetto:read",
        ...(credential ? { Authorization: `Bearer ${credential}` } : {}),
      },
    });
  expect((await app.fetch(request(), secured)).status).toBe(401);
  expect(verifyThroughBinding).not.toHaveBeenCalled();
  const toolList = (await (await app.fetch(request("provider:opaque:issued"), secured)).json()) as {
    result: { tools: { name: string }[] };
  };
  expect(toolList.result.tools.map((tool) => tool.name)).toEqual([
    "get_task_status",
    "list_task_artifacts",
  ]);
  expect(verifyThroughBinding).toHaveBeenCalledWith(resource, "provider:opaque:issued");
  for (const response of [
    null,
    { ...baseline, userId: "123457" },
    { ...baseline, audience: "https://elsewhere.example.test/mcp" },
    { ...baseline, expiresAt: 0 },
    { ...baseline, scope: ["quartetto:read"] },
    { ...baseline, scope: [...baseline.scope, "quartetto:start"] },
  ]) {
    verifyThroughBinding.mockResolvedValueOnce(response);
    expect((await app.fetch(request("provider:opaque:issued"), secured)).status).toBe(401);
  }
  expect(
    (
      await app.fetch(request("provider:opaque:issued"), {
        ...secured,
        MCP_OAUTH_AUTHORITY: undefined,
      })
    ).status,
  ).toBe(404);
  for (const grant of [
    { sub: "123456", projects: ["real-project"] },
    { sub: "123456", projects: ["oauth-sandbox"], start_client_id: "start-something" },
  ]) {
    expect(
      (
        await app.fetch(request("provider:opaque:issued"), {
          ...secured,
          MCP_EVENTS_OAUTH: JSON.stringify({ ...cfg, subjects: [grant] }),
        })
      ).status,
    ).toBe(404);
  }
});
