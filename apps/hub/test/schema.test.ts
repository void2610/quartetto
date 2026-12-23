import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyMigrations } from "./read-cost.js";

const TS = "2026-12-01T00:00:00.000Z";

describe("スキーマが守る決まり", () => {
  let mf: Miniflare;
  let db: D1Database;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default {}",
      d1Databases: { DB: "schema-test" },
    });
    db = await mf.getD1Database("DB");
    await applyMigrations(db);
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it("移行の番号は、適用済みの Hub で飛ばされないよう 0081 から続ける", async () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), "../migrations");
    const [schema, ...rest] = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
    expect(schema).toBe("0001_init.sql");
    expect(rest.filter((f) => f < "0081")).toEqual([]);
  });

  it("同じタスクの起動依頼は、進行中の重複だけを拒否する", async () => {
    await db
      .prepare(`INSERT INTO tasks (id, title, created_at, updated_at) VALUES ('one', '実装', ?, ?)`)
      .bind(TS, TS)
      .run();
    const start = (id: string) =>
      db
        .prepare(
          "INSERT INTO worker_starts (request_id, task_id, input, status, created_at, updated_at) VALUES (?, 'one', '{}', 'queued', ?, ?)",
        )
        .bind(id, TS, TS)
        .run();
    await start("first");
    for (const status of ["queued", "starting", "running", "held"]) {
      await db
        .prepare("UPDATE worker_starts SET status = ? WHERE request_id = 'first'")
        .bind(status)
        .run();
      await expect(start("second")).rejects.toThrow(/UNIQUE/);
    }
    await db
      .prepare("UPDATE worker_starts SET status = 'finished' WHERE request_id = 'first'")
      .run();
    await start("second");
  });

  it("プライマリを消しても、別の Worker をプライマリにしない", async () => {
    for (const id of ["a", "b"]) {
      await db
        .prepare(
          "INSERT INTO agents (id, kind, name, needs, abilities, config, enabled, sort_order, created_at, updated_at) VALUES (?, 'codex', ?, '[]', '[]', '{}', 1, 1, ?, ?)",
        )
        .bind(id, id, TS, TS)
        .run();
    }
    await db.prepare("INSERT INTO primary_agent (singleton, agent_id) VALUES (1, 'a')").run();
    const primary = async () =>
      (await db.prepare("SELECT id FROM dispatch_agents WHERE is_primary = 1").all()).results;
    expect(await primary()).toEqual([{ id: "a" }]);
    await db.prepare("DELETE FROM agents WHERE id = 'a'").run();
    expect(await primary()).toEqual([]);
  });

  it("枠の停止は、手動と使用量のうち遅いほうの期限を使う", async () => {
    const early = "2098-01-01T00:00:00Z";
    const late = "2099-01-01T00:00:00Z";
    const pools: [string, string | null, string | null][] = [
      ["manual", late, early],
      ["usage", early, late],
      ["auto", null, late],
    ];
    for (const [id, manual, usage] of pools) {
      await db
        .prepare(
          "INSERT INTO pools (id, paused_until, usage_paused_until, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(id, manual, usage, TS, TS)
        .run();
    }
    const { results } = await db.prepare("SELECT id, paused_until FROM pool_state").all();
    expect(results).toEqual(pools.map(([id]) => ({ id, paused_until: late })));
  });
});
