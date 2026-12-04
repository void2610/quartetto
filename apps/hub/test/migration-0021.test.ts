import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyMigrations } from "./read-cost.js";

// 0021 は memory_reviews を作り直すので、0020 までの行がそのまま残ることを確かめる
let mf: Miniflare;
let db: D1Database;
const dir = join(dirname(fileURLToPath(import.meta.url)), "../migrations");

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "quartetto-migration-0021-test" },
  });
  db = await mf.getD1Database("DB");
  await applyMigrations(db, (f) => f < "0021");
  await db
    .prepare(
      "INSERT INTO memory_reviews (id, kind, scope, title, why, memory_ids, status, choice, instruction, created_at, answered_at) VALUES ('mrv_0000000000000001', 'instruction', 'global', '指示', 'なぜ', '[\"mem_0000000000000001\"]', 'answered', 'free', 'まとめて', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')",
    )
    .run();
  const files = (await readdir(dir)).filter((f) => f.startsWith("0021"));
  expect(files).toHaveLength(1);
  await applyMigrations(db, (f) => f.startsWith("0021"));
});

afterAll(async () => {
  await mf.dispose();
});

describe("migration 0021 (記憶の見直しに stale を足す)", () => {
  it("0020 までの見直しの行が残り、stale を入れられ、知らない kind は弾く", async () => {
    const kept = await db
      .prepare(
        "SELECT kind, status, instruction FROM memory_reviews WHERE id = 'mrv_0000000000000001'",
      )
      .first();
    expect(kept).toEqual({ kind: "instruction", status: "answered", instruction: "まとめて" });
    const insert = (kind: string) =>
      db
        .prepare(
          "INSERT INTO memory_reviews (id, kind, scope, title, why, memory_ids, created_at) VALUES (?, ?, 'global', 't', 'w', '[]', '2026-12-04T00:00:00.000Z')",
        )
        .bind(`mrv_${kind}`, kind)
        .run();
    await insert("stale");
    await expect(insert("unknown")).rejects.toThrow();
    const index = await db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'memory_reviews_status'",
      )
      .first();
    expect(index).toBeTruthy();
  });
});
