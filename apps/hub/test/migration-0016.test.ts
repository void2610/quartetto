import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// migration 0016 の回帰テスト (Conductor の差し戻し 2026-12-02):
// 本番 D1 は foreign_keys = 1 で、supersedes が埋まった行があると DROP TABLE が FK 違反になる。
// 0001〜0015 を当てて supersedes 入りのデータを入れた状態から 0016 が通り、
// 作り直した AFTER UPDATE トリガー (memories_au) で更新が FTS 検索に効くことを確かめる。

let mf: Miniflare;
let db: D1Database;

function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let inTrigger = false;
  for (const line of sql.split("\n")) {
    current += `${line}\n`;
    if (/CREATE TRIGGER/i.test(line)) inTrigger = true;
    if (line.trimEnd().endsWith(";")) {
      if (inTrigger && !/^\s*END;/.test(line)) continue;
      inTrigger = false;
      statements.push(current.trim().replace(/;$/, ""));
      current = "";
    }
  }
  return statements.filter((s) => s.length > 0);
}

async function applyMigrationFile(name: string): Promise<void> {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "../migrations");
  const sql = await readFile(join(dir, name), "utf8");
  await db.batch(splitStatements(sql).map((s) => db.prepare(s)));
}

const TS = "2026-12-01T00:00:00.000Z";

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "quartetto-migration-0016-test" },
  });
  db = await mf.getD1Database("DB");
  const dir = join(dirname(fileURLToPath(import.meta.url)), "../migrations");
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const pre = files.filter((f) => f < "0016");
  expect(pre).toHaveLength(15);
  for (const f of pre) await applyMigrationFile(f);

  // 本番と同じく FK を有効にする
  await db.prepare("PRAGMA foreign_keys = 1").run();
  const fk = await db.prepare("PRAGMA foreign_keys").first<{ foreign_keys: number }>();
  expect(fk?.foreign_keys).toBe(1);
  // FK が効いていることの確認: 存在しない行への supersedes は弾かれる
  await expect(
    db
      .prepare(
        "INSERT INTO memories (id, scope, kind, content, source, status, supersedes, created_at, updated_at) VALUES ('mem_0000000000000099', 'global', 'fact', '違反テスト', 'doc:test', 'active', 'mem_ffffffffffffffff', ?, ?)",
      )
      .bind(TS, TS)
      .run(),
  ).rejects.toThrow();

  // supersedes が埋まった行 (本番の9件と同じ形) を入れる
  await db.batch([
    db
      .prepare(
        "INSERT INTO memories (id, scope, kind, content, source, status, supersedes, created_at, updated_at) VALUES ('mem_0000000000000001', 'global', 'fact', '移行前の古い本文アルファ', 'user', 'superseded', NULL, ?, ?)",
      )
      .bind(TS, TS),
    db
      .prepare(
        "INSERT INTO memories (id, scope, kind, content, source, status, supersedes, created_at, updated_at) VALUES ('mem_0000000000000002', 'global', 'fact', '移行前の新しい本文ベータ', 'user', 'active', 'mem_0000000000000001', ?, ?)",
      )
      .bind(TS, TS),
  ]);
});

afterAll(async () => {
  await mf.dispose();
});

describe("migration 0016 (lesson と source_kind)", () => {
  it("foreign_keys = 1 かつ supersedes 入りのデータでも通る (defer_foreign_keys)", async () => {
    await applyMigrationFile("0016_memory_lesson_source_kind.sql");
    const rows = await db
      .prepare("SELECT id, supersedes, source_kind FROM memories ORDER BY id")
      .all<{ id: string; supersedes: string | null; source_kind: string }>();
    expect(rows.results).toHaveLength(2);
    expect(rows.results[1]?.supersedes).toBe("mem_0000000000000001");
    // source = 'user' は human に移る
    expect(rows.results.every((r) => r.source_kind === "human")).toBe(true);
    // kind に lesson が入る
    await db
      .prepare(
        "INSERT INTO memories (id, scope, kind, content, source, source_kind, status, created_at, updated_at) VALUES ('mem_0000000000000003', 'global', 'lesson', '移行後の教訓', 'user', 'human', 'active', ?, ?)",
      )
      .bind(TS, TS)
      .run();
  });

  it("トリガーが3つとも作り直され、内容の更新が FTS 検索に効く (memories_au)", async () => {
    const triggers = await db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN ('memories_ai', 'memories_ad', 'memories_au') ORDER BY name",
      )
      .all<{ name: string }>();
    expect(triggers.results.map((t) => t.name)).toEqual([
      "memories_ad",
      "memories_ai",
      "memories_au",
    ]);

    const search = async (word: string): Promise<string[]> => {
      const { results } = await db
        .prepare(
          "SELECT m.id FROM memories m JOIN memories_fts f ON f.rowid = m.rowid WHERE memories_fts MATCH ?",
        )
        .bind(`"${word}"`)
        .all<{ id: string }>();
      return results.map((r) => r.id);
    };
    expect(await search("アルファ")).toContain("mem_0000000000000001");
    await db
      .prepare(
        "UPDATE memories SET content = '更新後の本文ガンマ' WHERE id = 'mem_0000000000000001'",
      )
      .run();
    expect(await search("ガンマ")).toContain("mem_0000000000000001");
    expect(await search("アルファ")).not.toContain("mem_0000000000000001");
  });
});
