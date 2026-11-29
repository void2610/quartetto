import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { D1_MAX_BIND_VARIABLES, wrapD1Database } from "./d1-limit.js";

let mf: Miniflare;
let db: D1Database;

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "quartetto-d1-limit-test" },
  });
  db = wrapD1Database(await mf.getD1Database("DB"));
});

afterAll(async () => {
  await mf.dispose();
});

describe("wrapD1Database (D1 の値の数の上限)", () => {
  it("上限ちょうど (100個) は通り、上限超え (101個) は bind で throw する", () => {
    const atLimit = Array.from({ length: D1_MAX_BIND_VARIABLES }, (_, i) => i);
    expect(() => db.prepare("SELECT 1").bind(...atLimit)).not.toThrow();
    expect(() => db.prepare("SELECT 1").bind(...atLimit, 100)).toThrow(/too many SQL variables/);
  });

  it("包んだ文でも batch と実行がそのまま動く", async () => {
    await db.batch([
      db.prepare("CREATE TABLE t (id TEXT PRIMARY KEY, v INTEGER)"),
      db.prepare("INSERT INTO t (id, v) VALUES (?, ?)").bind("a", 1),
      db.prepare("INSERT INTO t (id, v) VALUES (?, ?)").bind("b", 2),
    ]);
    const { results } = await db.prepare("SELECT id FROM t ORDER BY id").all<{ id: string }>();
    expect(results.map((r) => r.id)).toEqual(["a", "b"]);
    const row = await db.prepare("SELECT v FROM t WHERE id = ?").bind("b").first<{ v: number }>();
    expect(row?.v).toBe(2);
  });
});
