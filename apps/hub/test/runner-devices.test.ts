import { createHash, randomBytes } from "node:crypto";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { authorizedRunners, readyRunners, runnerHostFor } from "../src/runner-hosts.js";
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
