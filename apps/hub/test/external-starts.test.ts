import { Miniflare } from "miniflare";
import { afterEach, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { sha256Hex } from "../src/auth.js";
import { externalStartId } from "../src/external-clients.js";
import { admitExternalStarts } from "../src/routes/starts.js";
import { applyMigrations } from "./read-cost.js";
import { call, env, input, runner } from "./runner-fixture.js";

const endpoint = "external/starts";
const tokenA = "a".repeat(43);
const tokenB = "b".repeat(43);
const later = new Date(Date.now() + 86_400_000).toISOString();
const entry = async (id: string, token: string, extra: Record<string, unknown> = {}) => ({
  id,
  token_sha256: await sha256Hex(token),
  projects: ["game"],
  kinds: ["muse"],
  expires_at: later,
  ...extra,
});
const useClients = async (...entries: ReturnType<typeof entry>[]) => {
  env.EXTERNAL_START_CLIENTS = JSON.stringify(await Promise.all(entries));
};
const game = (id: string, extra: Record<string, unknown> = {}) => ({
  ...input,
  request_id: id,
  project_id: "game",
  kind: "muse",
  goal: `確認 ${id}`,
  ...extra,
});
const inbox = (client: string, id: string) =>
  env.DB.prepare(
    "SELECT status,reason FROM external_start_inbox WHERE client_id=? AND request_id=?",
  )
    .bind(client, id)
    .first<{ status: string; reason: string | null }>();

afterEach(() => {
  env.EXTERNAL_START_CLIENTS = undefined;
});

it("外部専用の鍵とプロジェクト・Worker・期限のみを認める。通常の受付は引き続き人間の発言を求める", async () => {
  const id = "auth";
  const payload = game(id);
  expect((await call(endpoint, payload, tokenA)).status).toBe(401);
  await useClients(
    entry("alice", tokenA),
    entry("bob", tokenB, { expires_at: "2020-01-01T00:00:00Z" }),
  );
  expect((await call(endpoint, payload, tokenB)).status).toBe(403);
  for (const invalid of ["", "hub", "dot", "relay"])
    expect((await call(endpoint, payload, invalid)).status).toBe(401);
  expect((await call(endpoint, { ...payload, project_id: "quartetto" }, tokenA)).status).toBe(403);
  expect((await call(endpoint, { ...payload, kind: "codex" }, tokenA)).status).toBe(403);
  expect((await call(endpoint, { ...payload, goal: "a".repeat(17000) }, tokenA)).status).toBe(413);
  expect((await call(endpoint, { ...payload, status: "accepted" }, tokenA)).status).toBe(400);
  expect(
    (await call(endpoint, { ...payload, human_message_id: "con_0123456789abcdef" }, tokenA)).status,
  ).toBe(400);
  expect(await inbox("alice", id)).toBeNull();
  expect((await call("projects", undefined, tokenA)).status).toBe(401);
  expect((await call("starts", payload, tokenA)).status).toBe(401);
  expect((await call("starts", payload, "dot")).status).toBe(400);
  expect(
    (await call("starts", game("external-reserved", { project_id: "quartetto" }), "dot")).status,
  ).toBe(400);
});

it("クライアントごとの ID と照会を分離し、同じ依頼を二重起動しない", async () => {
  const id = "shared";
  const alice = entry("alice", tokenA);
  const bob = entry("bob", tokenB);
  await useClients(alice, bob);
  expect((await call(endpoint, game(id), tokenA)).status).toBe(202);
  expect((await call(endpoint, game(id), tokenA)).status).toBe(202);
  expect((await call(endpoint, game(id, { goal: "別の Alice 指示" }), tokenA)).status).toBe(409);
  expect((await call(`${endpoint}/${id}`, undefined, tokenB)).status).toBe(404);
  expect((await call(endpoint, game(id, { goal: "Bob の指示" }), tokenB)).status).toBe(202);
  expect((await call(`${endpoint}/${id}`, undefined, tokenA)).body).toEqual({
    request_id: id,
    status: "pending",
    reason: null,
    worker_status: null,
  });
  expect((await call(`${endpoint}/${id}`, undefined, "hub")).status).toBe(401);
  const keys = await Promise.all([externalStartId("alice", id), externalStartId("bob", id)]);
  expect(keys[0]).not.toBe(keys[1]);
  const polled = await call(`${runner}poll?kinds=muse`, undefined, "relay");
  expect(polled.body.queued).toEqual(expect.arrayContaining(keys));
  await call(`${runner}poll?kinds=muse`, undefined, "relay");
  expect((await call(`${endpoint}/${id}`, undefined, tokenA)).body.worker_status).toBe("queued");
  expect((await call(`${endpoint}/${id}`, undefined, tokenB)).body.worker_status).toBe("queued");
  const start = await call(`starts/${keys[0]}`);
  expect(start.body.input.origin).toBe("external");
  expect(start.body.kind).toBe("muse");
  expect((await call(`starts/${keys[0]}`, undefined, "dot")).status).toBe(404);
  const events = await env.DB.prepare(
    "SELECT task_id FROM events WHERE type='start.external' AND json_extract(payload,'$.client_id')='alice' AND json_extract(payload,'$.request_id')=?",
  )
    .bind(id)
    .all<{ task_id: string }>();
  expect(events.results).toEqual([{ task_id: start.body.task_id }]);
  await useClients(entry("alice", tokenA, { projects: ["quartetto"] }), bob);
  expect((await call(`${endpoint}/${id}`, undefined, tokenA)).status).toBe(404);
  expect((await call(`${endpoint}/${id}`, undefined, tokenB)).status).toBe(200);
});

it("受付後の期限・設定変更を再確認し、設定が重複していれば受付を止める", async () => {
  const id = "expiring";
  await useClients(entry("alice", tokenA));
  expect((await call(endpoint, game(id), tokenA)).status).toBe(202);
  await useClients(entry("alice", tokenA, { expires_at: "2020-01-01T00:00:00Z" }));
  expect(await admitExternalStarts(env, false)).toBe(0);
  expect(await admitExternalStarts(env, true)).toBe(1);
  expect((await inbox("alice", id))?.status).toBe("refused");
  expect((await call(`starts/${await externalStartId("alice", id)}`)).status).toBe(404);
  for (const entries of [
    [entry("alice", tokenA), entry("bob", tokenA)],
    [entry("alice", tokenA), entry("alice", tokenB)],
  ]) {
    await useClients(...entries);
    expect((await call(endpoint, game("new"), tokenA)).status).toBe(401);
  }
});

it("旧受付経路に専用の経路も認証も残さない", async () => {
  await useClients(entry("alice", tokenA));
  expect((await call("duet/starts", game("retired"), tokenA)).status).toBe(401);
  const missing = await createApp().request(
    "/v1/duet/starts/retired",
    { headers: { Authorization: "Bearer hub" } },
    env,
  );
  expect(missing.status).toBe(404);
});

it("0066 は旧受付の保留だけを終了し、履歴を維持する", async () => {
  const mf = new Miniflare({
    modules: true,
    script: "export default {}",
    d1Databases: { DB: "external-migration" },
  });
  try {
    const db = await mf.getD1Database("DB");
    await applyMigrations(db, (name) => !name.startsWith("0066"));
    await db
      .prepare(
        "INSERT INTO duet_start_inbox(id,input,status,created_at,updated_at) VALUES ('duet-pending','{}','pending','old','old'),('duet-accepted','{}','accepted','old','old')",
      )
      .run();
    await applyMigrations(db, (name) => name.startsWith("0066"));
    const { results } = await db
      .prepare("SELECT id,status FROM duet_start_inbox ORDER BY id")
      .all();
    expect(results).toEqual([
      { id: "duet-accepted", status: "accepted" },
      { id: "duet-pending", status: "refused" },
    ]);
    expect(await db.prepare("SELECT count(*) count FROM external_start_inbox").first("count")).toBe(
      0,
    );
  } finally {
    await mf.dispose();
  }
});
