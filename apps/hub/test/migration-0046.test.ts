import { Miniflare } from "miniflare";
import { expect, it } from "vitest";
import { applyMigrations } from "./read-cost.js";

it("自動停止の印とリセット時刻が一致する期限だけを移し、上書きした手動停止を残す", async () => {
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "migration-0046-test" },
  });
  try {
    const db = await mf.getD1Database("DB");
    await applyMigrations(db, (f) => f < "0046");
    const auto = "2098-01-01T00:00:00Z";
    const manual = "2099-01-01T00:00:00Z";
    for (const [id, until] of [
      ["auto", auto],
      ["manual", manual],
    ] as const) {
      await db
        .prepare("INSERT INTO pools(id,paused_until,usage,created_at,updated_at) VALUES(?,?,?,?,?)")
        .bind(
          id,
          until,
          JSON.stringify({ paused_by_usage: true, windows: [{ resets_at: auto }] }),
          auto,
          auto,
        )
        .run();
    }
    await applyMigrations(db, (f) => f.startsWith("0046"));
    const rows = await db
      .prepare(
        "SELECT id,manual_paused_until,usage_paused_until,paused_until FROM pool_state ORDER BY id",
      )
      .all();
    expect(rows.results).toEqual([
      { id: "auto", manual_paused_until: null, usage_paused_until: auto, paused_until: auto },
      { id: "manual", manual_paused_until: manual, usage_paused_until: null, paused_until: manual },
    ]);
  } finally {
    await mf.dispose();
  }
});
