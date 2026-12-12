import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { wrapD1Database } from "./d1-limit.js";
import { type Recorder, applyMigrations, recordReads } from "./read-cost.js";

const TOKEN = "t";
const RELEASED = "lse_1111111111111111";
const ACTIVE = "lse_2222222222222222";
const DONE = "tsk_3333333333333333";
const CANCELLED = "tsk_4444444444444444";
const RUNNING = "tsk_5555555555555555";
let mf: Miniflare;
let rec: Recorder;
let env: Env;
const app = createApp();

async function req(path: string) {
  const res = await app.request(path, { headers: { Authorization: `Bearer ${TOKEN}` } }, env);
  expect(res.status).toBe(200);
  return res.json() as Promise<Record<string, unknown>>;
}

type Item = { id: string; stale_refs?: { id: string; state: string }[] };
const byId = (items: Item[]) => new Map(items.map((i) => [i.id, i]));

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "agenda-stale-test" },
  });
  const raw = await mf.getD1Database("DB");
  await applyMigrations(raw);
  const ts = "2026-01-01T00:00:00.000Z";
  const agenda = (id: string, content: string, ref: string | null, status = "open") =>
    raw
      .prepare(
        "INSERT INTO agenda (id, kind, content, ref, due_at, status, created_at, updated_at) VALUES (?, 'followup', ?, ?, ?, ?, ?, ?)",
      )
      .bind(id, content, ref, ts, status, ts, ts);
  await raw.batch([
    raw
      .prepare("INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'p1', ?, ?)")
      .bind(ts, ts),
    raw
      .prepare(
        "INSERT INTO agents (id, kind, name, needs, abilities, config, enabled, sort_order, created_at, updated_at) VALUES ('e1', 'muse', 'e1', '[]', '[]', '{}', 1, 10, ?, ?)",
      )
      .bind(ts, ts),
    ...[
      [RELEASED, "released"],
      [ACTIVE, "active"],
    ].map(([id, status]) =>
      raw
        .prepare(
          "INSERT INTO leases (id, agent_id, project_id, status, acquired_at, updated_at) VALUES (?, 'e1', 'p1', ?, ?, ?)",
        )
        .bind(id, status, ts, ts),
    ),
    ...[
      [DONE, "done"],
      [CANCELLED, "cancelled"],
      [RUNNING, "running"],
    ].map(([id, status]) =>
      raw
        .prepare(
          "INSERT INTO tasks (id, title, status, created_at, updated_at) VALUES (?, 't', ?, ?, ?)",
        )
        .bind(id, status, ts, ts),
    ),
    agenda("agd_a", `${RELEASED} を再開し ${DONE} の続きをする`, null),
    agenda("agd_b", "取り消したものの続き", CANCELLED),
    agenda("agd_c", `${ACTIVE} と ${RUNNING} の続き`, null),
    agenda("agd_d", "id を含まない項", null),
    agenda("agd_e", `${RELEASED} の済んだ項`, null, "done"),
  ]);
  rec = recordReads(wrapD1Database(raw));
  env = { DB: rec.db, HUB_TOKEN: TOKEN } as Env;
}, 60_000);

afterAll(async () => {
  await mf.dispose();
});

describe("開いた agenda の stale_refs", () => {
  it("GET /v1/agenda は閉じた lease・done・cancelled だけに印を付ける", async () => {
    rec.reset();
    const items = byId((await req("/v1/agenda?status=open")).items as Item[]);
    expect(items.get("agd_a")?.stale_refs).toEqual([
      { id: RELEASED, state: "released" },
      { id: DONE, state: "done" },
    ]);
    expect(items.get("agd_b")?.stale_refs).toEqual([{ id: CANCELLED, state: "cancelled" }]);
    expect(items.get("agd_c")?.stale_refs).toBeUndefined();
    expect(items.get("agd_d")?.stale_refs).toBeUndefined();
    // lease とタスクそれぞれ IN の1回の問い合わせだけ
    const staleQueries = rec.records.filter((r) => r.sql.includes("json_each"));
    expect(staleQueries).toHaveLength(2);
    expect(staleQueries.filter((r) => r.sql.includes("FROM leases"))).toHaveLength(1);
    expect(staleQueries.filter((r) => r.sql.includes("FROM tasks"))).toHaveLength(1);
  });

  it("閉じた agenda の項には印を付けない", async () => {
    const items = byId((await req("/v1/agenda")).items as Item[]);
    expect(items.get("agd_e")?.stale_refs).toBeUndefined();
  });

  it("GET /v1/summary の agenda.due にも同じ印が付く", async () => {
    const summary = await req("/v1/summary");
    const due = byId((summary.agenda as { due: Item[] }).due);
    expect(due.get("agd_a")?.stale_refs).toEqual([
      { id: RELEASED, state: "released" },
      { id: DONE, state: "done" },
    ]);
    expect(due.get("agd_b")?.stale_refs).toEqual([{ id: CANCELLED, state: "cancelled" }]);
    expect(due.get("agd_c")?.stale_refs).toBeUndefined();
    expect(due.get("agd_d")?.stale_refs).toBeUndefined();
  });
});
