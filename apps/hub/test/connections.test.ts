import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createConsoleService } from "../src/console-service.js";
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
  const ticket = await invite("hub", "laptop");
  const results = await Promise.all([redeem(ticket.invitation), redeem(ticket.invitation)]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
  const issued = results.find((r) => r.status === 200);
  expect(issued?.cache).toBe("no-store");
  const token = issued?.body.token;
  expect(token).toMatch(/^qtd_[0-9a-f]{64}$/);
  const list = await call("connections/keys");
  expect(list.body.items).toContainEqual(
    expect.objectContaining({ id: ticket.id, device: "laptop", role: "hub" }),
  );
  expect(JSON.stringify(list.body)).not.toContain("_hash");
  await env.DB.prepare(
    "INSERT INTO connection_keys(id,role,device,invitation_expires_at,created_at,revoked_at) VALUES('dev_retired','request','lab','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z')",
  ).run();
  const keys = await createConsoleService(env.DB).connectionKeys();
  // 廃止した用途の鍵は、名前の無い用途として画面に出さない
  expect(keys.some((key) => key.id === "dev_retired")).toBe(false);
  expect(keys).toEqual(list.body.items);
  const item = keys.find((key) => key.id === ticket.id);
  expect(Object.keys(item ?? {}).sort()).toEqual([
    "created_at",
    "device",
    "id",
    "invitation_expires_at",
    "redeemed_at",
    "revoked_at",
    "role",
  ]);
  expect(JSON.stringify(keys)).not.toContain(ticket.invitation);
  expect(JSON.stringify(keys)).not.toContain(token);
  const rows = await env.DB.prepare("SELECT * FROM connection_keys").all();
  const cached = await env.DB.prepare("SELECT * FROM idempotency").all();
  for (const value of [rows, cached, list.body, await self(token)]) {
    expect(JSON.stringify(value)).not.toContain(token);
    expect(JSON.stringify(value)).not.toContain(ticket.invitation);
  }
  expect(await self(token)).toMatchObject({
    status: 200,
    body: { id: ticket.id, role: "hub", device: "laptop" },
  });
});

it("未使用の招待の失効・期限切れと、再発行後の旧鍵の失効を区別する", async () => {
  const expired = await invite("hub");
  await env.DB.prepare("UPDATE connection_keys SET invitation_expires_at=created_at WHERE id=?")
    .bind(expired.id)
    .run();
  expect((await redeem(expired.invitation)).status).toBe(401);
  const closed = await invite("hub");
  expect((await revoke(closed.id)).status).toBe(200);
  expect((await redeem(closed.invitation)).status).toBe(401);
  const first = await issue("hub");
  const next = await issue("hub");
  const revoked = await revoke(first.id);
  expect((await revoke(first.id)).body).toEqual(revoked.body);
  expect((await self(first.token)).status).toBe(401);
  expect((await self(next.token)).status).toBe(200);
  expect((await self("dot")).status).toBe(401);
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
  expect(
    (await call("connections/invite", "admin", { role: "request", device: "test" })).status,
  ).toBe(400);
  const { token: runner } = await issue("runner");
  const { token: hub } = await issue("hub");
  for (const token of [runner, hub, "legacy"]) {
    expect((await call("connections/invite", token, { role: "hub", device: "test" })).status).toBe(
      403,
    );
    expect((await call("connections/keys", token)).status).toBe(403);
  }
  for (const token of [runner]) {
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
  // 中継の共有トークンは他の API を呼べても、Muse の鍵の発行・一覧・取り消しには使えない
  for (const [path, body] of [
    ["muse-keys", { name: "x", hosts: ["mac-a"] }],
    ["muse-keys", undefined],
    ["muse-keys/mky_x/revoke", {}],
    ["muse-keys/mky_x/hosts", { hosts: ["mac-a"] }],
  ] as const)
    expect((await call(path, "legacy", body)).status).toBe(403);
  expect((await call("muse-keys")).status).toBe(200);
  expect((await call("runner/mac-a/poll", hub)).status).toBe(403);
  expect((await call("runner/mac-a/poll", runner)).status).toBe(200);
  expect((await call("starts/missing", runner)).status).toBe(403);
  expect((await call("starts/missing", hub)).status).toBe(404);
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

it("管理端末と移行先の CLI で招待、接続確認、鍵の更新、失効まで行う", async () => {
  const root = await mkdtemp(join(tmpdir(), "qt-join-"));
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    const result = await app.request(
      `http://${req.headers.host}${req.url ?? "/"}`,
      {
        method: req.method,
        headers: {
          "Content-Type": "application/json",
          Authorization: req.headers.authorization ?? "",
        },
        body: data || undefined,
      },
      env,
    );
    res.writeHead(result.status);
    res.end(await result.text());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("テスト用ポートを取得できません");
    const hub = `http://127.0.0.1:${address.port}`;
    const admin = { HOME: join(root, "admin"), QT_HUB_URL: hub, QT_HUB_TOKEN: "admin" };
    const other = { HOME: join(root, "other") };
    const user = { HOME: join(root, "user") };
    const cli = async (environment: Record<string, string>, args: string[], success = true) => {
      const child = spawn(
        process.execPath,
        ["--import", "tsx", "tools/connection/src/cli.ts", ...args],
        {
          cwd: resolve("../.."),
          env: { ...environment, PATH: process.env.PATH },
        },
      );
      let output = "";
      for (const stream of [child.stdout, child.stderr])
        stream.on("data", (chunk) => {
          output += chunk;
        });
      child.stdin.end();
      const [code] = await once(child, "close");
      expect(output).not.toMatch(/qti_|qtd_|\badmin\b/);
      expect(code, output).toBe(success ? 0 : 1);
      return output;
    };
    const dir = join(root, "deployment");
    await cli(other, ["prepare", hub, dir, "mac-a/hub", "mac-a/relay"]);
    const manifest = await readFile(join(dir, "hashes.json"), "utf8");
    expect(manifest).not.toMatch(/qti_|qtd_/);
    const initial = { HOME: join(root, "initial") };
    const invitation = join(dir, "mac-a-hub.invite");
    expect(await cli(initial, ["join", invitation], false)).toContain("無効");
    env.CONNECTION_INVITES = manifest;
    try {
      await cli(initial, ["join", invitation]);
      expect(await cli(initial, ["check", "hub"])).toContain("確認");
      const legacy = join(root, "legacy");
      await writeFile(legacy, "old-key");
      await cli(initial, ["link", "relay", legacy]);
      const relay = join(dir, "mac-a-relay.invite");
      expect(await cli(initial, ["join", relay, "--replace"], false)).toContain("外部管理");
      await cli(initial, ["join", relay, "--migrate"]);
      expect(await readFile(legacy, "utf8")).toBe("old-key");
      expect(await cli(initial, ["check", "relay"])).toContain("確認");
    } finally {
      env.CONNECTION_INVITES = undefined;
    }
    expect(await cli(initial, ["check", "hub"])).toContain("確認");
    const first = join(root, "ticket");
    const second = join(root, "new");
    const output = await cli(admin, ["invite", "hub", "laptop", first]);
    const { id } = JSON.parse(await readFile(first, "utf8"));
    expect(output).toContain(id);
    expect((await stat(first)).mode & 0o777).toBe(0o600);
    await cli({ ...user, QT_HUB_URL: "https://other.example.org" }, ["join", first], false);
    await cli(user, ["join", first]);
    const file = join(user.HOME, ".config/quartetto/keys/hub");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await cli(user, ["export"]))).toEqual({ hub_url: hub });
    expect(await cli(user, ["check", "hub"])).toContain(id);
    expect(await cli(other, ["join", first], false)).toContain("使用済み");
    const previous = await readFile(file, "utf8");
    const backup = join(root, "old");
    await writeFile(backup, previous);
    await cli(admin, ["invite", "hub", "laptop", second]);
    expect(await cli(user, ["join", second], false)).toContain("--replace");
    await cli(user, ["join", second, "--replace"]);
    expect((await readFile(file, "utf8")) === previous).toBe(false);
    const old = { ...other, QT_HUB_URL: hub, QT_HUB_TOKEN_FILE: backup };
    expect(await cli(old, ["check", "hub"])).toContain(id);
    await cli(admin, ["revoke", id]);
    expect(await cli(old, ["check", "hub"], false)).toContain("失効");
    expect(await cli(user, ["check", "hub"])).toContain("確認");
    expect(await cli(admin, ["list"])).toContain(`${id}\tlaptop\thub\t失効`);
    const runner = join(root, "runner");
    await cli(admin, ["invite", "runner", "mac-a", runner]);
    expect(await cli({ ...user, QT_RELAY_HOST: "mac-b" }, ["join", runner], false)).toContain(
      "ホスト",
    );
    await cli(user, ["join", runner]);
    expect(await cli(user, ["check", "runner"])).toContain("確認");
    expect(await cli(user, ["check", "hub"])).toContain("確認");
    expect(await cli({ ...user, QT_RELAY_TOKEN_FILE: file }, ["check", "relay"], false)).toContain(
      "権限",
    );
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("デプロイで登録した招待は同じ Hub と端末と用途で一度だけ使え、失効後も復活しない", async () => {
  const code = `qti_${randomBytes(32).toString("hex")}`;
  const item = {
    id: "dev_1234567812345678",
    device: "mac-a",
    role: "runner",
    invitation_hash: createHash("sha256").update(code).digest("hex"),
  };
  const bundle = {
    hub_url: "http://localhost",
    created_at: new Date().toISOString(),
    items: [item],
  };
  const redeem = () => call("connections/redeem", code, {});
  const configure = (changes: Record<string, unknown>) => {
    env.CONNECTION_INVITES = JSON.stringify({ ...bundle, ...changes });
  };
  try {
    expect((await redeem()).status).toBe(401);
    for (const invalid of [
      { hub_url: "https://other.example" },
      { created_at: new Date(Date.now() - 901000).toISOString() },
      { created_at: new Date(Date.now() + 901000).toISOString() },
      { items: [item, item] },
      { items: [{ ...item, role: "admin" }] },
      { items: [{ ...item, invitation_hash: "0".repeat(64) }] },
      { items: [{ ...item, invitation: code }] },
    ]) {
      configure(invalid);
      expect((await redeem()).status).toBe(401);
    }
    configure({ items: [{ ...item, device: "mac-b" }] });
    expect((await redeem()).status).toBe(400);
    configure({ items: [{ ...item, device: "mac-b", role: "relay" }] });
    expect((await redeem()).status).toBe(404);
    configure({});
    const results = await Promise.all([redeem(), redeem()]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
    const issued = results.find((r) => r.status === 200);
    expect(issued?.body).toMatchObject({ id: item.id, device: "mac-a", role: "runner" });
    expect(issued?.cache).toBe("no-store");
    const token = issued?.body.token;
    expect((await call("connections/self", token)).body).toMatchObject({
      role: "runner",
      runner_host: "mac-a",
    });
    expect(
      (await call("connections/invite", token, { device: "laptop", role: "hub" })).status,
    ).toBe(403);
    expect((await call(`connections/keys/${item.id}/revoke`, "admin", {})).status).toBe(200);
    expect((await redeem()).status).toBe(401);
    expect((await call("connections/self", token)).status).toBe(401);
  } finally {
    env.CONNECTION_INVITES = undefined;
  }
});
