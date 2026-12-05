import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyMigrations } from "./read-cost.js";

// 0024 は console_messages を作り直して action の CHECK に 'check' を足す。列・既定値・索引・データが残ることを確かめる
let mf: Miniflare;
let db: D1Database;
const TS = "2026-12-05T00:00:00.000Z";
type Column = {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
};
let before: Column[] = [];

const columns = async (): Promise<Column[]> =>
  (await db.prepare("PRAGMA table_info(console_messages)").all<Column>()).results.map(
    ({ name, type, notnull, dflt_value, pk }) => ({ name, type, notnull, dflt_value, pk }),
  );

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "quartetto-migration-0024-test" },
  });
  db = await mf.getD1Database("DB");
  await applyMigrations(db, (f) => f < "0024");
  await db.prepare("PRAGMA foreign_keys = 1").run();
  await db
    .prepare(
      `INSERT INTO console_messages (id, action, ref, text, created_at, picked_at, source, delivered_at, delivery_failed_at) VALUES ('con_0000000000000001', 'stop', 'tsk_0000000000000001', NULL, '${TS}', '${TS}', 'console', '${TS}', NULL)`,
    )
    .run();
  // source を書かない行 (既定値の 'console' が入る)
  await db
    .prepare(
      `INSERT INTO console_messages (id, action, ref, text, created_at) VALUES ('con_0000000000000002', 'note', NULL, 'こんにちは', '${TS}')`,
    )
    .run();
  await expect(
    db
      .prepare(
        `INSERT INTO console_messages (id, action, ref, created_at) VALUES ('con_0000000000000003', 'check', 'tsk_0000000000000001', '${TS}')`,
      )
      .run(),
  ).rejects.toThrow();
  before = await columns();
  await applyMigrations(db, (f) => f.startsWith("0024"));
});

afterAll(async () => {
  await mf.dispose();
});

describe("migration 0024 (console_messages の action に check を足す)", () => {
  it("列・型・NOT NULL・既定値は作り直す前と同じ", async () => {
    expect(await columns()).toEqual(before);
    expect(before.map((c) => c.name)).toEqual([
      "id",
      "action",
      "ref",
      "text",
      "created_at",
      "picked_at",
      "source",
      "delivered_at",
      "delivery_failed_at",
    ]);
  });

  it("既存の行がそのまま残る", async () => {
    const rows = await db
      .prepare("SELECT * FROM console_messages ORDER BY id")
      .all<Record<string, unknown>>();
    expect(rows.results).toEqual([
      {
        id: "con_0000000000000001",
        action: "stop",
        ref: "tsk_0000000000000001",
        text: null,
        created_at: TS,
        picked_at: TS,
        source: "console",
        delivered_at: TS,
        delivery_failed_at: null,
      },
      {
        id: "con_0000000000000002",
        action: "note",
        ref: null,
        text: "こんにちは",
        created_at: TS,
        picked_at: null,
        source: "console",
        delivered_at: null,
        delivery_failed_at: null,
      },
    ]);
  });

  it("check は入り、知らない action は断る。索引も残る", async () => {
    await db
      .prepare(
        `INSERT INTO console_messages (id, action, ref, created_at) VALUES ('con_0000000000000003', 'check', 'tsk_0000000000000001', '${TS}')`,
      )
      .run();
    await expect(
      db
        .prepare(
          `INSERT INTO console_messages (id, action, created_at) VALUES ('con_0000000000000004', 'restart', '${TS}')`,
        )
        .run(),
    ).rejects.toThrow();
    const indexes = await db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'console_messages' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all<{ name: string }>();
    expect(indexes.results.map((r) => r.name)).toEqual([
      "console_messages_created",
      "console_messages_picked",
    ]);
    const fk = await db.prepare("PRAGMA foreign_key_check").all();
    expect(fk.results).toEqual([]);
  });
});
