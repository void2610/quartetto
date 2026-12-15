import { Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { applyMigrations } from "./read-cost.js";

const app = createApp();
const mf = new Miniflare({
  modules: true,
  script: "export default {}",
  d1Databases: { DB: "devices" },
});
let env: Env;
const forwarded: Request[] = [];

async function call(path: string, token = "admin", body?: unknown, method = body ? "POST" : "GET") {
  const res = await app.request(
    `/v1/${path}`,
    {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-Quartetto-Device": "forged",
        "Idempotency-Key": "repeated",
      },
      body: JSON.stringify(body),
    },
    env,
  );
  return {
    status: res.status,
    cache: res.headers.get("Cache-Control"),
    body: JSON.parse(await res.text()),
  };
}
beforeAll(async () => {
  const db = await mf.getD1Database("DB");
  await applyMigrations(db);
  env = {
    DB: db,
    HUB_TOKEN: "admin",
    START_RUNNER_HOST: "mac-a",
    START_REQUEST_TOKEN: "dot",
    RELAY_AGENT_TOKENS: JSON.stringify({ "mac-a": "legacy" }),
    RELAY_HUB: {
      getByName: () => ({
        fetch: async (input: Request | string, init?: RequestInit) => {
          forwarded.push(new Request(input, init));
          return Response.json({ ok: true });
        },
      }),
    } as unknown as DurableObjectNamespace,
  };
  expect(
    (
      await call(
        "hosts/mac-a",
        "admin",
        {
          name: "Mac A",
          start: "relay",
          max_concurrency: null,
          one_lease_per_project: true,
          access_policy: null,
          config: { ssh_host: "mac-a", platform: "darwin", repo_root: "~/src" },
          enabled: true,
          sort_order: 1,
        },
        "PUT",
      )
    ).status,
  ).toBe(200);
});
afterAll(() => mf.dispose());

async function invite(role: string, device = "mac-a") {
  const res = await call("connections/invite", "admin", { role, device });
  expect(res.status).toBe(201);
  expect(res.cache).toBe("no-store");
  return res.body;
}
const redeem = (code: string) => call("connections/redeem", code, {});
const revoke = (id: string) => call(`connections/keys/${id}/revoke`, "admin", {});
const self = (token: string) => call("connections/self", token);
async function issue(role: string) {
  const ticket = await invite(role);
  const result = await redeem(ticket.invitation);
  expect(result.status).toBe(200);
  return result.body;
}

it("同時に引き換えても一度だけ発行し、平文を一覧・認証表・応答キャッシュに残さない", async () => {
  const ticket = await invite("request", "laptop");
  const results = await Promise.all([redeem(ticket.invitation), redeem(ticket.invitation)]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
  const issued = results.find((r) => r.status === 200);
  expect(issued?.cache).toBe("no-store");
  const token = issued?.body.token;
  expect(token).toMatch(/^qtd_[0-9a-f]{64}$/);
  const list = await call("connections/keys");
  expect(list.body.items).toContainEqual(
    expect.objectContaining({ id: ticket.id, device: "laptop", role: "request" }),
  );
  expect(JSON.stringify(list.body)).not.toContain("_hash");
  const rows = await env.DB.prepare("SELECT * FROM connection_keys").all();
  const cached = await env.DB.prepare("SELECT * FROM idempotency").all();
  for (const value of [rows, cached, list.body, await self(token)]) {
    expect(JSON.stringify(value)).not.toContain(token);
    expect(JSON.stringify(value)).not.toContain(ticket.invitation);
  }
  expect(await self(token)).toMatchObject({
    status: 200,
    body: { id: ticket.id, role: "request", device: "laptop" },
  });
});

it("未使用の招待の失効・期限切れと、再発行後の旧鍵の失効を区別する", async () => {
  const expired = await invite("request");
  await env.DB.prepare("UPDATE connection_keys SET invitation_expires_at=created_at WHERE id=?")
    .bind(expired.id)
    .run();
  expect((await redeem(expired.invitation)).status).toBe(401);
  const closed = await invite("request");
  expect((await revoke(closed.id)).status).toBe(200);
  expect((await redeem(closed.invitation)).status).toBe(401);
  const first = await issue("request");
  const next = await issue("request");
  const revoked = await revoke(first.id);
  expect((await revoke(first.id)).body).toEqual(revoked.body);
  expect((await self(first.token)).status).toBe(401);
  expect((await self(next.token)).status).toBe(200);
  expect((await self("dot")).body).toMatchObject({ role: "request", legacy: true });
  expect((await self("legacy")).body).toMatchObject({
    role: "relay",
    legacy: true,
    device: "mac-a",
  });
});

it("端末鍵には用途とホストごとの操作だけを許す", async () => {
  expect(
    (await call("connections/invite", "admin", { role: "runner", device: "mac-b" })).status,
  ).toBe(400);
  expect(
    (await call("connections/invite", "admin", { role: "relay", device: "missing" })).status,
  ).toBe(404);
  const { token: request } = await issue("request");
  const { token: runner } = await issue("runner");
  const { token: hub } = await issue("hub");
  for (const token of [request, runner, hub, "legacy"]) {
    expect(
      (await call("connections/invite", token, { role: "request", device: "test" })).status,
    ).toBe(403);
    expect((await call("connections/keys", token)).status).toBe(403);
  }
  for (const token of [request, runner]) {
    expect((await call("leases", token, {})).status).toBe(403);
    expect(
      (await call("artifacts", token, { task_id: "tsk_other", lease_id: "lse_other" }, "PUT"))
        .status,
    ).toBe(403);
    expect((await call("tasks/tsk_other", token)).status).toBe(403);
    expect((await call("runner/mac-b/poll", token)).status).toBe(403);
  }
  expect((await call("projects", hub)).status).toBe(200);
  expect((await call("muse-keys", hub, {})).status).toBe(403);
  expect((await call("runner/mac-a/poll", hub)).status).toBe(403);
  expect((await call("runner/mac-a/poll", request)).status).toBe(403);
  expect((await call("runner/mac-a/poll", runner)).status).toBe(200);
  expect((await call("starts/missing", runner)).status).toBe(403);
  expect((await call("starts/missing", request)).status).toBe(404);
});

it("Relay の接続には鍵 ID だけを渡し、旧鍵の接続だけを切断する", async () => {
  const old = await issue("relay");
  const next = await issue("relay");
  const connect = (token: string) => call("relay/mac-a/agent", token);
  expect((await call("relay/mac-b/agent", old.token)).status).toBe(401);
  expect((await call("runner/mac-a/poll", old.token)).status).toBe(403);
  expect((await call("projects", old.token)).status).toBe(403);
  expect((await connect("legacy")).status).toBe(200);
  expect(forwarded.at(-1)?.headers.has("X-Quartetto-Device")).toBe(false);
  expect((await connect(old.token)).status).toBe(200);
  expect(forwarded.at(-1)?.headers.get("X-Quartetto-Device")).toBe(old.id);
  expect(forwarded.at(-1)?.headers.has("Authorization")).toBe(false);
  expect((await connect(next.token)).status).toBe(200);
  expect((await revoke(old.id)).status).toBe(200);
  expect(forwarded.at(-1)?.url).toMatch(/\/mac-a\/disconnect-device$/);
  expect(await forwarded.at(-1)?.text()).toBe(old.id);
  expect((await connect(old.token)).status).toBe(401);
  expect((await connect(next.token)).status).toBe(200);
});
