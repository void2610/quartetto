import { Miniflare } from "miniflare";
import { expect, it } from "vitest";
import { applyMigrations } from "./read-cost.js";

it("無効な Worker の明示指定も移行時に保ち、削除しても別の Worker をプライマリにしない", async () => {
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "migration-0050-test" },
  });
  try {
    const db = await mf.getD1Database("DB");
    await applyMigrations(db, (f) => f < "0050");
    await db
      .prepare(`INSERT INTO agents (id, kind, name, needs, abilities, config, enabled, sort_order, created_at, updated_at)
      VALUES ('m','muse','Muse','[]','[]','{}',1,10,'',''),
             ('c','codex','Codex','[]','[]','{}',0,20,'','')`)
      .run();
    await db.prepare("INSERT INTO primary_agent VALUES (1,'c')").run();
    await applyMigrations(db, (f) => f.startsWith("0050"));
    const selected = () =>
      db.prepare("SELECT id FROM dispatch_agents WHERE is_primary = 1").first("id");
    expect(await selected()).toBe("c");
    await db.prepare("DELETE FROM agents WHERE id='c'").run();
    expect(await selected()).toBeNull();
  } finally {
    await mf.dispose();
  }
});
