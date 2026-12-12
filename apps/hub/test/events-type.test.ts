import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { wrapD1Database } from "./d1-limit.js";
import { applyMigrations, queryPlan } from "./read-cost.js";

const TOKEN = "t";
const TASK_A = "tsk_aaaaaaaaaaaaaaaa";
const TASK_B = "tsk_bbbbbbbbbbbbbbbb";
let mf: Miniflare;
let db: D1Database;
let env: Env;
const app = createApp();

type EventItem = { seq: number; task_id: string | null; type: string };

async function getEvents(query: string): Promise<EventItem[]> {
  const res = await app.request(
    `/v1/events?${query}`,
    { headers: { Authorization: `Bearer ${TOKEN}` } },
    env,
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { items: EventItem[] };
  return body.items;
}

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "events-type-test" },
  });
  db = await mf.getD1Database("DB");
  await applyMigrations(db);
  const ts = "2026-01-01T00:00:00.000Z";
  const task = (id: string) =>
    db
      .prepare(
        "INSERT INTO tasks (id, title, status, created_at, updated_at) VALUES (?, 't', 'open', ?, ?)",
      )
      .bind(id, ts, ts);
  const event = (seq: number, taskId: string, type: string) =>
    db
      .prepare(
        "INSERT INTO events (seq, task_id, lease_id, type, payload, created_at) VALUES (?, ?, NULL, ?, '{}', ?)",
      )
      .bind(seq, taskId, type, ts);
  await db.batch([
    task(TASK_A),
    task(TASK_B),
    event(1, TASK_A, "worker.status"),
    event(2, TASK_A, "task.status"),
    event(3, TASK_B, "worker.status"),
    event(4, TASK_A, "lease.released"),
    event(5, TASK_A, "worker.status"),
    event(6, TASK_B, "task.status"),
    event(7, TASK_A, "worker.status"),
    event(8, TASK_B, "worker.status"),
  ]);
  env = { DB: wrapD1Database(db), HUB_TOKEN: TOKEN } as Env;
}, 60_000);

afterAll(async () => {
  await mf.dispose();
});

describe("GET /v1/events の type の絞り込み", () => {
  it("type を付けると別の type が返らない", async () => {
    const items = await getEvents("type=worker.status");
    expect(items.map((e) => e.seq)).toEqual([1, 3, 5, 7, 8]);
    expect(items.every((e) => e.type === "worker.status")).toBe(true);
  });

  it("存在しない type は 0 件", async () => {
    expect(await getEvents("type=no.such.type")).toEqual([]);
  });

  it("type と task_id の併用で両方が効く", async () => {
    const items = await getEvents(`type=worker.status&task_id=${TASK_A}`);
    expect(items.map((e) => e.seq)).toEqual([1, 5, 7]);
    expect(items.every((e) => e.type === "worker.status" && e.task_id === TASK_A)).toBe(true);
  });

  it("after・limit と併用しても seq の昇順と件数が守られる", async () => {
    const items = await getEvents("type=worker.status&after=1&limit=2");
    expect(items.map((e) => e.seq)).toEqual([3, 5]);
    const rest = await getEvents("type=worker.status&after=5&limit=10");
    expect(rest.map((e) => e.seq)).toEqual([7, 8]);
  });

  it("type 指定の問い合わせは events(type, seq) の索引を使い一時 B-tree を使わない", async () => {
    const plan = await queryPlan(
      db,
      "SELECT * FROM events WHERE seq > ? AND type = ? ORDER BY seq ASC LIMIT ?",
      [0, "worker.status", 50],
    );
    expect(plan).toContain("events_type_seq");
    expect(plan).not.toContain("TEMP B-TREE");
  });
});
