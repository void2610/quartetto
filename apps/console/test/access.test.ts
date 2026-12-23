import { beforeAll, describe, expect, it } from "vitest";
import { AccessError, type AccessJwk, verifyAccessJwt } from "../src/access.js";
import { type ConsoleEnv, handleConsoleRequest } from "../src/index.js";
import { localRequest } from "../src/local.js";

const TEAM = "https://example-team.cloudflareaccess.com";
const AUD = "test-aud-tag";

let privateKey: CryptoKey;
let jwks: { keys: AccessJwk[] };

function b64url(data: Uint8Array | string): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

async function sign(payload: Record<string, unknown>): Promise<string> {
  const header = b64url(JSON.stringify({ alg: "RS256", kid: "test-key", typ: "JWT" }));
  const body = b64url(JSON.stringify(payload));
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    privateKey,
    new TextEncoder().encode(`${header}.${body}`),
  );
  return `${header}.${body}.${b64url(new Uint8Array(sig))}`;
}

const nowSec = Math.floor(Date.now() / 1000);
const validPayload = {
  iss: TEAM,
  aud: AUD,
  exp: nowSec + 600,
  email: "human@example.com",
};

beforeAll(async () => {
  // テストでは自前で作った鍵で署名した JWT を使う (CN-02)
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  privateKey = pair.privateKey;
  const pub = await crypto.subtle.exportKey("jwk", pair.publicKey);
  jwks = { keys: [{ ...pub, kid: "test-key" }] };
});

describe("Access JWT の検証 (CN-02)", () => {
  it("自前の鍵で署名した正しい JWT は通る", async () => {
    const token = await sign(validPayload);
    const payload = await verifyAccessJwt(token, { teamDomain: TEAM, aud: AUD, jwks });
    expect(payload.email).toBe("human@example.com");
  });
  it("署名を改ざんすると AccessError", async () => {
    const token = await sign(validPayload);
    // 末尾の文字は詰め物のビットを含み、元が同じ文字だと改ざんにならないので、署名の中ほどの1文字を必ず違う文字にする
    const [head, body, sig = ""] = token.split(".");
    const i = Math.floor(sig.length / 2);
    const tampered = `${head}.${body}.${sig.slice(0, i)}${sig[i] === "A" ? "B" : "A"}${sig.slice(i + 1)}`;
    await expect(
      verifyAccessJwt(tampered, { teamDomain: TEAM, aud: AUD, jwks }),
    ).rejects.toBeInstanceOf(AccessError);
  });
  it("aud が違うと弾く", async () => {
    const token = await sign({ ...validPayload, aud: "other" });
    await expect(
      verifyAccessJwt(token, { teamDomain: TEAM, aud: AUD, jwks }),
    ).rejects.toBeInstanceOf(AccessError);
  });
  it("期限切れは弾く", async () => {
    const token = await sign({ ...validPayload, exp: nowSec - 10 });
    await expect(
      verifyAccessJwt(token, { teamDomain: TEAM, aud: AUD, jwks }),
    ).rejects.toBeInstanceOf(AccessError);
  });
  it("トークンが無ければ弾く", async () => {
    await expect(
      verifyAccessJwt(null, { teamDomain: TEAM, aud: AUD, jwks }),
    ).rejects.toBeInstanceOf(AccessError);
  });
});

describe("Console Worker の 403 (CN-02)", () => {
  const rpcCalls: unknown[] = [];
  const env: ConsoleEnv = {
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    ACCESS_JWKS_JSON: "",
    HUB: {
      runnerDevices: async () => {
        rpcCalls.push("runners");
        return { devices: [] };
      },
      inviteRunner: async (host: string) => {
        rpcCalls.push({ invite: host });
        return { host };
      },
      changeRunner: async (input: unknown) => {
        rpcCalls.push({ change: input });
        return { ok: true };
      },
      changeWorkspace: async (input: unknown) => {
        rpcCalls.push({ workspace: input });
        return { ok: true };
      },
      connectionKeys: async () => {
        rpcCalls.push("keys");
        return [];
      },
      status: async () => ({ machines: [] }) as never,
      refusals: async () => ({ reasons: [] }) as never,
      updateProject: async (input: unknown) => {
        rpcCalls.push({ updateProject: input });
        return { ok: true, skipped: [] };
      },
      createProject: async (input: unknown) => {
        rpcCalls.push({ createProject: input });
        return { id: "new" };
      },
      archiveProject: async (input: unknown) => {
        rpcCalls.push({ archiveProject: input });
        return { ok: true };
      },
      waitForChange: async () => true,
    } as unknown as ConsoleEnv["HUB"],
  };

  it("端末管理の情報はログイン後だけ返し、招待コードもキャッシュしない", async () => {
    const token = await sign(validPayload);
    const base = "https://console.example";
    const request = (
      auth: string,
      action = "",
      input?: object,
      origin = base,
      type = "application/json",
    ) =>
      handleConsoleRequest(
        new Request(`${base}/api/runners${action}`, {
          method: input ? "POST" : "GET",
          headers: { "Cf-Access-Jwt-Assertion": auth, Origin: origin, "Content-Type": type },
          body: JSON.stringify(input),
        }),
        { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) },
      );
    const before = rpcCalls.length;
    expect((await request("")).status).toBe(403);
    expect((await request(token, "/invite", {})).status).toBe(400);
    expect(rpcCalls).toHaveLength(before);
    const res = await request(token);
    expect(await res.json()).toEqual({ devices: [] });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(rpcCalls.pop()).toBe("runners");
    const host = "laptop";
    for (const [op, input] of [
      ["invite", { host }],
      ["change", { host, key_id: "dev_0123456789abcdef", enabled: true }],
      ["workspace", { host, project: null, previous: "~/src", path: "~/repos" }],
    ] as const) {
      const action = `/${op}`;
      expect((await request("", action, input)).status).toBe(403);
      expect((await request(token, action, input, "https://other.example")).status).toBe(403);
      expect((await request(token, action, input, base, "text/plain")).status).toBe(403);
      expect(rpcCalls).toHaveLength(before);
      const response = await request(token, action, input, base, "application/json; charset=utf-8");
      expect(response.status).toBe(op === "invite" ? 201 : 200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(rpcCalls.pop()).toEqual({ [op]: op === "invite" ? host : input });
    }
  });

  it("接続用の鍵はログイン後の一覧だけを許し、キャッシュしない", async () => {
    const token = await sign(validPayload);
    const request = (auth: string, method = "GET") =>
      handleConsoleRequest(
        new Request("https://console.example/api/connections", {
          method,
          headers: { "Cf-Access-Jwt-Assertion": auth },
        }),
        { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) },
      );
    const before = rpcCalls.length;
    expect((await request("")).status).toBe(403);
    expect((await request(token, "POST")).status).toBe(404);
    expect(rpcCalls).toHaveLength(before);
    const res = await request(token);
    expect(await res.json()).toEqual([]);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(rpcCalls.pop()).toBe("keys");
  });

  it("JWT が無ければ /api/status は 403", async () => {
    const res = await handleConsoleRequest(new Request("https://console.example/api/status"), {
      ...env,
      ACCESS_JWKS_JSON: JSON.stringify(jwks),
    });
    expect(res.status).toBe(403);
  });
  it("検証に失敗した JWT は 403", async () => {
    const res = await handleConsoleRequest(
      new Request("https://console.example/api/status", {
        headers: { "Cf-Access-Jwt-Assertion": "a.b.c" },
      }),
      { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) },
    );
    expect(res.status).toBe(403);
  });
  it("正しい JWT では RPC の status が返る", async () => {
    const token = await sign(validPayload);
    const e = { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) };
    const headers = { "Cf-Access-Jwt-Assertion": token };
    const snap = await handleConsoleRequest(
      new Request("https://console.example/api/status", { headers }),
      e,
    );
    expect(snap.status).toBe(200);
    expect(await snap.json()).toEqual({ machines: [] });
  });
  it("タスクの一覧や操作は受け付けない。扱うのは対話エージェントの側", async () => {
    const token = await sign(validPayload);
    const e = { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) };
    for (const [path, method] of [
      ["snapshot", "GET"],
      ["tasks/tsk_1", "GET"],
      ["tasks/tsk_1/cancel", "POST"],
      ["artifacts", "GET"],
    ]) {
      const res = await handleConsoleRequest(
        new Request(`https://console.example/api/${path}`, {
          method,
          headers: { "Cf-Access-Jwt-Assertion": token },
        }),
        e,
      );
      expect(res.status).toBe(404);
    }
  });
  it("プロジェクトの設定・追加・アーカイブは、Console からの JSON だけを RPC へ渡す", async () => {
    const token = await sign(validPayload);
    const e = { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) };
    const before = rpcCalls.length;
    const send = (action: string, headers: Record<string, string>) =>
      handleConsoleRequest(
        new Request(`https://console.example/api/projects/${action}`, {
          method: "POST",
          headers: { "Cf-Access-Jwt-Assertion": token, ...headers },
          body: JSON.stringify({ id: action }),
        }),
        e,
      );
    const json = { "Content-Type": "application/json" };
    expect((await send("settings", json)).status).toBe(200);
    expect((await send("create", json)).status).toBe(201);
    expect((await send("archive", json)).status).toBe(200);
    expect((await send("settings", { ...json, Origin: "https://other.example" })).status).toBe(403);
    expect((await send("archive", { "Content-Type": "text/plain" })).status).toBe(403);
    expect(rpcCalls.slice(before)).toEqual([
      { updateProject: { id: "settings" } },
      { createProject: { id: "create" } },
      { archiveProject: { id: "archive" } },
    ]);
  });
  it("CN-25: /api/wait は Hub の waitForChange の結果を返す", async () => {
    const token = await sign(validPayload);
    const e = { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) };
    const headers = { "Cf-Access-Jwt-Assertion": token };
    const res = await handleConsoleRequest(
      new Request("https://console.example/api/wait", { headers }),
      e,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ changed: true });
  });
});

it("ローカル用のログインは起動したオリジン、署名、送信元を照合し、本番の入口では使わない", async () => {
  const origin = `http://qt-${"1".repeat(24)}.localhost:8788`;
  const env = {
    LOCAL_ORIGIN: origin,
    ACCESS_JWKS_JSON: JSON.stringify(jwks),
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    HUB: { status: async () => ({ ok: true }) } as unknown as ConsoleEnv["HUB"],
  };
  const login = (token: string) =>
    localRequest(
      new Request(`${origin}/__local/login`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ login: token }).toString(),
      }),
      env,
    );
  expect((await login("bad")).status).toBe(403);
  expect((await login(await sign({ ...validPayload, exp: 0 }))).status).toBe(403);
  const token = await sign(validPayload);
  const session = await login(token);
  expect(session.status).toBe(303);
  expect(session.headers.get("Set-Cookie")).toContain("HttpOnly");
  expect(session.headers.get("Set-Cookie")).toContain("SameSite=Strict");
  const cookie = session.headers.get("Set-Cookie")?.split(";")[0] ?? "";
  const request = (url = origin, source = origin) =>
    new Request(`${url}/api/status`, { headers: { cookie, origin: source } });
  expect((await localRequest(request(), env)).status).toBe(200);
  expect((await localRequest(request("https://console.example.org"), env)).status).toBe(403);
  expect((await localRequest(request(origin, "https://other.example.org"), env)).status).toBe(403);
  expect(
    (
      await localRequest(
        new Request(`${origin}/api/status`, { headers: { "Cf-Access-Jwt-Assertion": token } }),
        env,
      )
    ).status,
  ).toBe(403);
  expect((await handleConsoleRequest(request(), env)).status).toBe(403);
});
