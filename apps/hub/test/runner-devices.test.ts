import { createHash, randomBytes } from "node:crypto";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { authorizedRunners, readyRunners, runnerHostFor } from "../src/runner-hosts.js";
import { changeWorkspace } from "../src/workspace-settings.js";
import { applyMigrations } from "./read-cost.js";

const app = createApp();
const mf = new Miniflare({
  modules: true,
  script: "export default {}",
  d1Databases: { DB: "runner-devices" },
});
let env: Env;
const token = () => `qtd_${randomBytes(32).toString("hex")}`;
const hash = (input: string) => createHash("sha256").update(input).digest("hex");

async function call(path: string, auth = "admin", body?: unknown, method = body ? "POST" : "GET") {
  const res = await app.request(
    `/v1/${path}`,
    {
      method,
      headers: { Authorization: `Bearer ${auth}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    env,
  );
  return { status: res.status, body: JSON.parse(await res.text()) };
}
async function add(host: string) {
  const create = await call(
    `hosts/${host}`,
    "admin",
    {
      name: host,
      start: "relay",
      max_concurrency: 1,
      one_lease_per_project: true,
      access_policy: null,
      config: { ssh_host: host, platform: "darwin", repo_root: "~/src" },
      enabled: true,
      sort_order: 1,
    },
    "PUT",
  );
  expect(create.status).toBe(200);
  const invite = await call("connections/invite", "admin", { device: host, role: "relay" });
  return (await call("connections/redeem", invite.body.invitation, {})).body;
}
beforeAll(async () => {
  const DB = await mf.getD1Database("DB");
  await applyMigrations(DB);
  env = { DB, HUB_TOKEN: "admin", START_RUNNER_HOST: "desk" };
});
afterAll(() => mf.dispose());

it("接続した端末の鍵は承認後に有効にし、フォルダが開ける端末だけに依頼する", async () => {
  const relay = await add("laptop");
  const key = token();
  const proposal = "relay/laptop/runner";
  const propose = { key_hash: hash(key) };
  expect((await call(proposal, "admin", propose)).status).toBe(401);
  expect((await call(proposal, relay.token, propose)).status).toBe(200);
  expect((await call(proposal, relay.token, { key_hash: hash(token()) })).status).toBe(412);
  const devices = (await call("connections/runners")).body;
  expect(devices[0].state).toBe("pending");
  expect(JSON.stringify(devices)).not.toContain(propose.key_hash);
  const enable = { host: "laptop", key_id: devices[0].key_id, enabled: true };
  expect((await call("connections/runners", relay.token, enable)).status).toBe(403);
  expect((await call("runner/laptop/poll", key)).status).toBe(401);
  expect(
    (await call("connections/runners", "admin", { ...enable, key_id: "dev_0000000000000000" }))
      .status,
  ).toBe(412);
  expect((await call("connections/runners", "admin", enable)).status).toBe(200);
  expect((await call("connections/runners", "admin", enable)).status).toBe(200);
  expect((await call("connections/runners", key, enable)).status).toBe(403);
  expect((await call("runner/desk/poll", key)).status).toBe(403);
  expect((await call("runner/laptop/poll", key)).status).toBe(200);
  expect(await authorizedRunners(env)).toEqual(["desk", "laptop"]);
  expect((await readyRunners(env)).hosts).toEqual(["desk"]);
  const plan = (await call("connections/runner", key)).body;
  expect(plan.root).toBe("~/src");
  const health = { root: "denied", projects: {}, muse: false };
  expect((await call("connections/runner", key, { version: plan.version, health })).status).toBe(
    200,
  );
  expect((await readyRunners(env)).hosts).toEqual(["desk"]);
  expect((await call("connections/runners")).body[0].state).toBe("blocked");
  health.root = "ok";
  expect((await call("connections/runner", key, { version: plan.version, health })).status).toBe(
    200,
  );
  expect((await readyRunners(env)).hosts).toEqual(["desk", "laptop"]);
  expect(runnerHostFor(await readyRunners(env), { host_id: null, kind: "muse" })).toBe("desk");
  expect((await readyRunners(env, "unknown")).hosts).toEqual(["desk"]);
  await env.DB.prepare(
    "UPDATE runner_nodes SET checked_at='2000-01-01T00:00:00Z' WHERE host_id='laptop'",
  ).run();
  expect((await readyRunners(env)).hosts).toEqual(["desk"]);
  expect((await call("connections/runners")).body[0].state).toBe("offline");
  expect((await call("connections/runners", "admin", { ...enable, enabled: false })).status).toBe(
    200,
  );
  expect((await call("runner/laptop/poll", key)).status).toBe(403);
  expect((await call("connections/runner", key)).body.enabled).toBe(false);
  expect((await call("connections/runners", "admin", enable)).status).toBe(200);
  expect((await call(`connections/keys/${enable.key_id}/revoke`, "admin", {})).status).toBe(200);
  expect((await call(proposal, relay.token, propose)).status).toBe(412);
  expect((await call("connections/runners", "admin", enable)).status).toBe(412);
  expect((await call("runner/laptop/poll", key)).status).toBe(401);
  expect(await authorizedRunners(env)).toEqual(["desk"]);
});

it("ホストをまたぐ申請と失効済みの中継からの承認を拒む", async () => {
  const relay = await add("office");
  expect((await call("relay/laptop/runner", relay.token, { key_hash: hash(token()) })).status).toBe(
    401,
  );
  expect((await call("relay/office/runner", relay.token, { key_hash: hash(token()) })).status).toBe(
    200,
  );
  const devices = (await call("connections/runners")).body;
  const key_id = devices.find((row: { host: string }) => row.host === "office").key_id;
  await call(`connections/keys/${relay.id}/revoke`, "admin", {});
  expect(
    (await call("connections/runners", "admin", { host: "office", key_id, enabled: true })).status,
  ).toBe(412);
});

it("参加コードは一度だけ引き換え、別ホストの上書きや平文の保存をしない", async () => {
  env.RUNNER_HUB_URL = "https://hub.example";
  env.RUNNER_REPOSITORY = "owner/repo";
  env.RUNNER_BUNDLE = {
    fetch: async () => Response.json({ relay: "file", runner: "file" }),
  } as unknown as Env["RUNNER_BUNDLE"];
  const issue = () => call("connections/runner-invite", "admin", { host: "lab" });
  const first = await issue();
  expect(first.status).toBe(201);
  const second = await issue();
  const code = second.body.code;
  const get = (key: string) => call("connections/installer", key, {});
  expect((await get("admin")).status).toBe(401);
  expect((await get(first.body.code)).status).toBe(401);
  expect((await get(code)).body).toMatchObject({
    existing: false,
    host: "lab",
    repository: "owner/repo",
  });
  const saved = await env.DB.prepare("SELECT * FROM runner_invitations").all();
  expect(JSON.stringify(saved).includes(code)).toBe(false);
  const relay = token();
  const runner = token();
  const registration = {
    host: "lab",
    root: "~/作業 用",
    platform: "linux",
    runner_hash: hash(runner),
    relay_hash: hash(relay),
  };
  const enroll = (diff = {}) => call("connections/enroll", code, { ...registration, ...diff });
  expect((await enroll({ host: "desk" })).status).toBe(401);
  expect((await enroll({ root: "~/../unsafe" })).status).toBe(400);
  expect((await enroll({ root: "~/$(command)" })).status).toBe(400);
  expect((await enroll({ relay_hash: registration.runner_hash })).status).toBe(400);
  expect((await Promise.all([enroll(), enroll()])).map((r) => r.status).sort()).toEqual([201, 401]);
  expect((await issue()).status).toBe(409);
  expect((await get(code)).status).toBe(401);
  expect((await get(relay)).body).toMatchObject({ existing: true, host: "lab" });
  expect((await call("connections/self", relay)).body.role).toBe("relay");
  expect((await call("connections/runner", runner)).body.root).toBe("~/作業 用");
  expect((await call("connections/runner-invite", runner, { host: "office2" })).status).toBe(403);
  expect((await call("runner/lab/poll", relay)).status).toBe(403);
  expect(
    (await call("connections/runners")).body.find((v: { host: string }) => v.host === "lab").state,
  ).toBe("checking");
  const keys = await env.DB.prepare("SELECT * FROM connection_keys WHERE device='lab'").all();
  expect(keys.results).toHaveLength(2);
  expect(JSON.stringify(keys).includes(runner) || JSON.stringify(keys).includes(relay)).toBe(false);
  const stale = await call("connections/runner-invite", "admin", { host: "expired" });
  await env.DB.prepare("UPDATE runner_invitations SET expires_at='2001-01-01T00:00:00Z'").run();
  expect((await get(stale.body.code)).status).toBe(401);
});

it("端末ごとの作業先変更は古い確認結果だけを失効させ、別端末の指定や対象制限を残す", async () => {
  const host = "lab-path";
  const relay = await add(host);
  const key = token();
  await call(`relay/${host}/runner`, relay.token, { key_hash: hash(key) });
  const devices = (await call("connections/runners")).body;
  const key_id = devices.find((row: { host: string }) => row.host === host).key_id;
  expect((await call("connections/runners", "admin", { key_id, host, enabled: true })).status).toBe(
    200,
  );
  for (const project of ["one", "two", "fixed"]) {
    const extra =
      project === "fixed"
        ? { local: { host: "another", path: "~/other" } }
        : { repo_paths: { another: "~/other/custom" } };
    const result = await call(
      `projects/${project}`,
      "admin",
      {
        status: "active",
        name: project,
        repo: `owner/${project}`,
        config: { ...extra, branch_policy: { mode: "pr", base: "main" }, default_requires: [] },
      },
      "PUT",
    );
    expect(result.status).toBe(200);
  }
  const plan = async () => (await call("connections/runner", key)).body;
  const initial = await plan();
  expect(initial.projects).toEqual({ one: "~/src/one", two: "~/src/two" });
  expect(initial.repositories).toEqual(["one", "two"]);
  const report = {
    version: initial.version,
    health: { root: "ok", projects: { one: "ok", two: "ok" }, muse: false },
  };
  expect((await call("connections/runner", key, report)).status).toBe(200);
  const input = { host, project: "one", previous: null, path: "~/作業 フォルダ/別名" };
  await expect(changeWorkspace(env.DB, { ...input, project: "fixed" })).rejects.toThrow(
    "指定された端末",
  );
  await expect(changeWorkspace(env.DB, { ...input, path: "bad" })).rejects.toThrow(/フォルダ/);
  await expect(changeWorkspace(env.DB, { ...input, path: "~/foo/../bad" })).rejects.toThrow(
    /フォルダ/,
  );
  await changeWorkspace(env.DB, input);
  expect((await plan()).projects.one).toBe(input.path);
  expect((await readyRunners(env, "one")).hosts).not.toContain(host);
  expect((await readyRunners(env, "two")).hosts).toContain(host);
  expect((await call("connections/runner", key, report)).status).toBe(409);
  await expect(changeWorkspace(env.DB, input)).rejects.toThrow(/別の画面/);
  await changeWorkspace(env.DB, { host, project: null, previous: "~/src", path: "/mnt/work" });
  expect((await readyRunners(env, "two")).hosts).not.toContain(host);
  expect((await plan()).projects).toEqual({ one: input.path, two: "/mnt/work/two" });
  await changeWorkspace(env.DB, { ...input, path: null, previous: input.path });
  expect((await plan()).projects.one).toBe("/mnt/work/one");
  expect((await call("projects/one")).body.config.repo_paths).toEqual({
    another: "~/other/custom",
  });
});

it("管理者の招待でのみ実行鍵を交換し、端末の許可状態を維持してから作業先を再確認する", async () => {
  const host = "rotation";
  const relay = await add(host);
  const old = token();
  env.RELAY_AGENT_TOKENS = JSON.stringify({ [host]: "legacy" });
  const proposal = `relay/${host}/runner`;
  expect((await call(proposal, "legacy", { key_hash: hash(old) })).status).toBe(403);
  expect((await call(proposal, relay.token, { key_hash: hash(old) })).status).toBe(200);
  const state = async () =>
    (await call("connections/runners")).body.find((row: { host: string }) => row.host === host);
  const allow = async (key_id: string, enabled: boolean) =>
    call("connections/runners", "admin", { key_id, host, enabled });
  const issue = async () => call("connections/invite", "admin", { role: "runner", device: host });
  expect((await issue()).status).toBe(400);
  const oldId = (await state()).key_id;
  expect((await allow(oldId, true)).status).toBe(200);
  const check = await call("connections/runner", old);
  const report = { version: check.body.version, health: { root: "ok", projects: {}, muse: false } };
  expect((await call("connections/runner", old, report)).status).toBe(200);
  const invitation = await issue();
  expect((await state()).state).toBe("ready");
  const { token: active, id } = (await call("connections/redeem", invitation.body.invitation, {}))
    .body;
  expect(await state()).toMatchObject({
    key_id: id,
    enabled: true,
    state: "checking",
    health: null,
  });
  const poll = `runner/${host}/poll`;
  expect((await call(poll, old)).status).toBe(403);
  expect((await call("connections/self", old)).body.runner_host).toBeUndefined();
  expect((await call(poll, active)).status).toBe(200);
  expect((await call("connections/runner", active, report)).status).toBe(409);
  expect((await allow(oldId, false)).status).toBe(412);
  expect((await allow(id, false)).status).toBe(200);
  await call(`connections/keys/${id}/revoke`, "admin", {});
  expect((await call(proposal, relay.token, { key_hash: hash(token()) })).status).toBe(412);
  expect((await call(poll, active)).status).toBe(401);
  const next = (await call("connections/redeem", (await issue()).body.invitation, {})).body;
  expect(await state()).toMatchObject({ key_id: next.id, state: "disabled" });
  expect((await call("connections/self", next.token)).body.runner_host).toBe(host);
  expect((await call(poll, next.token)).status).toBe(403);
  expect((await allow(next.id, true)).status).toBe(200);
  expect((await call(poll, next.token)).status).toBe(200);
});

it("作業中の台では実行用の鍵を替えさせず、終わったら同じ招待で引き換えられる", async () => {
  const host = "busy-rotation";
  const relay = await add(host);
  const old = token();
  expect((await call(`relay/${host}/runner`, relay.token, { key_hash: hash(old) })).status).toBe(
    200,
  );
  const state = async () =>
    (await call("connections/runners")).body.find((row: { host: string }) => row.host === host);
  const oldId = (await state()).key_id;
  expect(
    (await call("connections/runners", "admin", { key_id: oldId, host, enabled: true })).status,
  ).toBe(200);
  const issue = () => call("connections/invite", "admin", { role: "runner", device: host });
  const invitation = (await issue()).body.invitation;
  const ts = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO tasks (id, title, status, created_at, updated_at) VALUES ('tsk_busyrot', 't', 'open', ?, ?)",
  )
    .bind(ts, ts)
    .run();
  await env.DB.prepare(
    "INSERT INTO worker_starts(request_id,task_id,input,status,host_id,created_at,updated_at) VALUES ('req_busyrot','tsk_busyrot','{}','running',?,?,?)",
  )
    .bind(host, ts, ts)
    .run();
  const refused = await issue();
  expect(refused.status).toBe(412);
  expect(refused.body.error.message).toContain(host);
  const early = await call("connections/redeem", invitation, {});
  expect(early.status).toBe(412);
  expect((await state()).key_id).toBe(oldId);
  expect((await call(`runner/${host}/poll`, old)).status).toBe(200);
  await env.DB.prepare(
    "UPDATE worker_starts SET status='finished' WHERE request_id='req_busyrot'",
  ).run();
  const redeemed = await call("connections/redeem", invitation, {});
  expect(redeemed.status).toBe(200);
  expect((await state()).key_id).toBe(redeemed.body.id);
  expect((await call(`runner/${host}/poll`, old)).status).toBe(403);
});
