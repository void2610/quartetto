import { Miniflare } from "miniflare";
import { afterAll, expect, it, vi } from "vitest";
import { type AuthEnv, createAuthServer } from "../src/server.js";

// Only the platform base class is mocked. The provider's OAuth logic and the KV implementation are real.
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));

const cf = new Miniflare({
  modules: true,
  script: "export default {}",
  kvNamespaces: ["OAUTH_KV"],
});
afterAll(() => cf.dispose());

const issuer = "https://auth.example.test";
const resource = "https://hub.example.test/mcp";
const client = "https://chatgpt.com/connector_platform_oauth_redirect";
const verifier = "x".repeat(43);
const challenge = Buffer.from(
  await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
).toString("base64url");
const ctx = { waitUntil() {} } as ExecutionContext;
const redirect = (res: Response) =>
  new URL(res.headers.get("Location") ?? "https://missing.invalid");
const cookies = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((one) => one.split(";")[0])
    .join("; ");
const body = (values: Record<string, string>, cookie?: string): RequestInit => ({
  method: "POST",
  body: new URLSearchParams(values),
  headers: cookie ? { Cookie: cookie } : undefined,
});

it("uses the provider's real code, PKCE, consent, upstream identity and audience checks over isolated KV", async () => {
  const env: AuthEnv = {
    OAUTH_KV: (await cf.getKVNamespace("OAUTH_KV")) as never,
    ISSUER: issuer,
    RESOURCE: resource,
    OPENAI_REDIRECT_URI: client,
    GITHUB_CLIENT_ID: "fixture-id",
    GITHUB_CLIENT_SECRET: "fixture-secret",
    GITHUB_OWNER_IDS: "[123456]",
  };
  let identity: unknown = { id: 54321, login: "an-allowed-looking-name" };
  let scope = "";
  let redirectGitHub = false;
  const upstream = vi.fn(async (url: string | URL | Request, options?: RequestInit) => {
    expect(options?.redirect).toBe("manual");
    if (String(url) === "https://github.com/login/oauth/access_token") {
      expect(Object.fromEntries(new URLSearchParams(String(options?.body)))).toMatchObject({
        client_id: "fixture-id",
        code: "fixture-code",
        redirect_uri: `${issuer}/github/callback`,
        code_verifier: expect.stringMatching(/^[\w-]{43,128}$/),
      });
      if (redirectGitHub)
        return new Response(null, {
          status: 307,
          headers: { Location: "https://example.invalid" },
        });
      return Response.json({ access_token: "gho_only_fixture", scope });
    }
    expect(String(url)).toBe("https://api.github.com/user");
    return Response.json(identity);
  });
  const server = createAuthServer(env, upstream);
  const request = (path: string, options?: RequestInit) =>
    server.fetch(new Request(`${issuer}${path}`, options), ctx);
  const metadata = (await (
    await request("/.well-known/oauth-authorization-server")
  ).json()) as Record<string, unknown>;
  expect(metadata).toMatchObject({
    issuer,
    code_challenge_methods_supported: expect.arrayContaining(["S256"]),
    authorization_response_iss_parameter_supported: true,
  });
  const register = (uri: string) =>
    request("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: [uri],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
  expect((await register("https://chatgpt.com.example.invalid/path")).status).toBe(400);
  const registered = await register(client);
  expect(registered.status).toBe(201);
  const { client_id } = (await registered.json()) as { client_id: string };
  const authorize = (patch: Record<string, string> = {}) =>
    request(
      `/authorize?${new URLSearchParams({
        response_type: "code",
        client_id,
        redirect_uri: client,
        scope: "quartetto:read",
        resource,
        state: "client-csrf",
        code_challenge: challenge,
        code_challenge_method: "S256",
        ...patch,
      })}`,
    );
  expect((await authorize({ scope: "quartetto:read quartetto:start" })).status).toBe(400);
  expect((await authorize({ code_challenge_method: "plain" })).status).toBe(400);
  expect((await authorize({ resource: "https://other.example.test/mcp" })).status).toBe(400);
  const approve = async () => {
    const form = await authorize();
    expect(form.status).toBe(200);
    expect(form.headers.get("Content-Security-Policy")).toContain(
      "form-action 'self' https://github.com https://chatgpt.com; frame-ancestors 'none'",
    );
    const html = await form.text();
    expect(html).toContain('<form action="/authorize" method="post">');
    const handle = html.match(/name="handle" value="([^"]+)"/)?.[1] ?? "";
    expect(handle).not.toBe("");
    const login = await request("/authorize", body({ handle, decision: "approve" }, cookies(form)));
    expect(login.status).toBe(303);
    expect(
      (await request("/authorize", body({ handle, decision: "approve" }, cookies(form)))).status,
    ).toBe(400);
    const target = redirect(login);
    expect(target.origin).toBe("https://github.com");
    expect(target.searchParams.get("code_challenge_method")).toBe("S256");
    expect(target.searchParams.has("scope")).toBe(false);
    const path = `/github/callback?${new URLSearchParams({ state: target.searchParams.get("state") ?? "", code: "fixture-code" })}`;
    return { path, cookie: cookies(login) };
  };
  const other = await approve();
  const wrongBrowser = await request(other.path);
  expect(wrongBrowser.status).toBe(400);
  expect(await wrongBrowser.text()).toContain("[callback-cookie-missing]");
  expect(upstream).not.toHaveBeenCalled();
  expect((await request(other.path, { headers: { Cookie: other.cookie } })).status).toBe(403);
  identity = { id: 123456, login: "ignored-username" };
  scope = "repo";
  const broad = await approve();
  expect((await request(broad.path, { headers: { Cookie: broad.cookie } })).status).toBe(403);
  scope = "";
  redirectGitHub = true;
  const redirectAttempt = await approve();
  const rejected = await request(redirectAttempt.path, {
    headers: { Cookie: redirectAttempt.cookie },
  });
  expect(rejected.status).toBe(502);
  expect(await rejected.text()).toContain("[github-exchange-redirect]");
  redirectGitHub = false;
  const good = await approve();
  const authorized = await request(good.path, { headers: { Cookie: good.cookie } });
  expect(authorized.status).toBe(302);
  const result = redirect(authorized);
  expect(result.origin + result.pathname).toBe(client);
  expect(result.searchParams.get("iss")).toBe(issuer);
  expect(result.searchParams.get("state")).toBe("client-csrf");
  expect((await request(good.path, { headers: { Cookie: good.cookie } })).status).toBe(400);
  const code = result.searchParams.get("code") ?? "";
  const exchange = (code_verifier: string, target = resource) =>
    request(
      "/oauth/token",
      body({
        code,
        code_verifier,
        client_id,
        redirect_uri: client,
        resource: target,
        grant_type: "authorization_code",
      }),
    );
  expect((await exchange("y".repeat(43))).status).toBe(400);
  const exchanged = await exchange(verifier);
  expect(exchanged.status).toBe(200);
  const { access_token } = (await exchanged.json()) as { access_token: string };
  expect(await server.validateToken("https://other.example.test/mcp", access_token)).toBeNull();
  expect(await server.validateToken(resource, "123456:forged-credential")).toBeNull();
  expect(await server.validateToken(resource, access_token)).toMatchObject({
    audience: resource,
    userId: "123456",
    scope: ["quartetto:read", "quartetto:project:oauth-sandbox"],
  });
  expect(
    await createAuthServer({ ...env, GITHUB_OWNER_IDS: "[54321]" }).validateToken(
      resource,
      access_token,
    ),
  ).toBeNull();
});
