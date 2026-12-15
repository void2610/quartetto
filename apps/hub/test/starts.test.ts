import { Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { projectBody } from "./fixtures.js";
import { applyMigrations } from "./read-cost.js";

const app = createApp();
const mf = new Miniflare({
  modules: true,
  script: "export default {}",
  d1Databases: { DB: "starts" },
});
let env: Env;
async function call(path: string, body?: unknown, token = "hub", method = body ? "POST" : "GET") {
  const res = await app.request(
    `/v1/${path}`,
    {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    env,
  );
  return { status: res.status, body: JSON.parse(await res.text()) };
}
beforeAll(async () => {
  const db = await mf.getD1Database("DB");
  await applyMigrations(db);
  env = {
    DB: db,
    HUB_TOKEN: "hub",
    START_REQUEST_TOKEN: "dot",
    START_RUNNER_HOST: "mac02",
    RELAY_AGENT_TOKENS: JSON.stringify({ mac02: "relay", other: "other" }),
  } as Env;
  const put = async (path: string, body: unknown) =>
    expect((await call(path, body, "hub", "PUT")).status).toBe(200);
  await put("projects/quartetto", projectBody("Quartetto", "example/quartetto"));
  await put("projects/game", projectBody("Game", null));
  await put("hosts/mac02", {
    name: "MAC02",
    start: "relay",
    max_concurrency: null,
    one_lease_per_project: true,
    access_policy: null,
    config: { ssh_host: "mac02", platform: "darwin", repo_root: "~/src" },
    enabled: true,
    sort_order: 10,
  });
  await db
    .prepare("UPDATE hosts SET labels=? WHERE id='mac02'")
    .bind(JSON.stringify(["tool:codex", "os:macos", "reach:ssh", "key:codex"]))
    .run();
  await put("agents/codex", {
    kind: "codex",
    name: "Codex",
    pool_id: null,
    needs: ["tool:codex"],
    abilities: ["coding"],
    max_concurrency: null,
    config: { cli_path: "~/.local/bin/qt-test-codex", model: null },
    enabled: true,
    sort_order: 1,
  });
});
afterAll(() => mf.dispose());

const input = {
  request_id: "example",
  project_id: "quartetto",
  goal: "確認",
  acceptance: ["結果を報告"],
};
const runner = "runner/mac02/";
it("登録用の鍵と他ホストには起動権を渡さない", async () => {
  expect((await call("leases", undefined, "dot")).status).toBe(401);
  expect((await call(`${runner}poll`, undefined, "dot")).status).toBe(401);
  expect((await call(`${runner}poll`, undefined, "other")).status).toBe(403);
  expect((await call("runner/other/poll")).status).toBe(403);
  expect((await call("starts", { ...input, project_id: "game" }, "dot")).status).toBe(400);
  expect((await call("starts", { ...input, agent_id: "claude" }, "dot")).status).toBe(400);
});
it("再送と同時取得を一度に限り、不明な起動は保留し、確定した失敗だけを回収する", async () => {
  const ordinary = await call("tasks", { project_id: "quartetto", title: "通常の依頼" });
  expect(ordinary.status).toBe(201);
  const [a, b] = await Promise.all([call("starts", input, "dot"), call("starts", input, "dot")]);
  expect(a.status).toBe(200);
  expect(b.body.task_id).toBe(a.body.task_id);
  expect(await env.DB.prepare("SELECT count(*) n FROM tasks WHERE title='確認'").first("n")).toBe(
    1,
  );
  expect((await call("starts", { ...input, goal: "別件" }, "dot")).status).toBe(409);
  expect((await call(`${runner}poll`, undefined, "relay")).body.queued).toEqual(["example"]);
  const manual = { project_id: "quartetto", agent_id: "codex", host_id: "mac02" };
  expect((await call("leases", { ...manual, task_id: a.body.task_id })).status).toBe(409);
  const busy = await call("leases", { ...manual, task_id: ordinary.body.id });
  expect(busy.status).toBe(201);
  const claim = () => call(`${runner}example/claim`, {}, "relay");
  expect((await claim()).body.start).toBeNull();
  const read = async () => (await call("starts/example", undefined, "dot")).body;
  expect((await read()).reason).toBe("project_busy");
  await call(`leases/${busy.body.id}/release`, {});
  const claims = await Promise.all([claim(), claim()]);
  expect(claims.filter((r) => r.body.start)).toHaveLength(1);
  const { lease_id, version } = await read();
  expect(lease_id).toBeTruthy();
  expect((await call(`leases/${lease_id}/release`, {})).status).toBe(403);
  const report = (status: string, v = version) =>
    call(`${runner}example/report`, { lease_id, status, reason: "確認", version: v });
  expect(
    (
      await call(`${runner}example/report`, {
        lease_id,
        version,
        status: "finished",
        result: { lease_id, task_id: ordinary.body.id, status: "done" },
      })
    ).status,
  ).toBe(400);
  expect((await report("held")).status).toBe(200);
  expect((await report("failed")).status).toBe(409);
  expect((await claim()).body.start).toBeNull();
  expect((await call(`leases/${lease_id}`)).body.status).toBe("active");
  expect((await report("failed", version + 1)).status).toBe(200);
  expect((await call(`leases/${lease_id}`)).body.status).toBe("released");
  expect((await call("starts", input, "dot")).body.status).toBe("failed");
  expect((await claim()).body.start).toBeNull();
});
