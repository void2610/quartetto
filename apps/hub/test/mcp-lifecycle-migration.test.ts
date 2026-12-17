import { Miniflare } from "miniflare";
import { expect, it } from "vitest";
import { applyMigrations } from "./read-cost.js";

it("upgrades 0067 subscriptions, signing rotation and leased retry attempts without replay", async () => {
  const mf = new Miniflare({
    modules: true,
    script: "export default {}",
    d1Databases: { DB: "mcp-lifecycle-migrate" },
  });
  try {
    const db = await mf.getD1Database("DB");
    await applyMigrations(db, (file) => file < "0069");
    const now = Date.now();
    const stamp = new Date(now).toISOString();
    await db.batch([
      db
        .prepare(
          "INSERT INTO projects(id,name,repo,config,status,created_at,updated_at) VALUES ('fixture','Fixture',NULL,'{}','active',?,?)",
        )
        .bind(stamp, stamp),
      db
        .prepare(`INSERT INTO mcp_event_subscriptions VALUES ('s','owner','fixture','task.stalled',
        'https://receiver.example.test/cb','encrypted-current','secret-digest','encrypted-prior',?,?,?)`)
        .bind(now + 60_000, now, now + 86_400_000),
      db
        .prepare(
          "INSERT INTO mcp_task_events VALUES ('evt_legacy','task.stalled','fixture','task','lease',?,?)",
        )
        .bind(stamp, stamp),
      db
        .prepare(`UPDATE mcp_event_deliveries SET attempts=4,status='pending',claim_id='existing-lock',
        response_code=503,due_at=? WHERE event_id='evt_legacy'`)
        .bind(now + 600_000),
    ]);
    await applyMigrations(db, (file) => file.startsWith("0069"));
    expect(await db.prepare("SELECT * FROM mcp_event_subscriptions").first()).toMatchObject({
      id: "s",
      secret_ciphertext: "encrypted-current",
      previous_secret_ciphertext: "encrypted-prior",
      expires_at: now + 86_400_000,
    });
    expect(await db.prepare("SELECT * FROM mcp_event_deliveries").first()).toMatchObject({
      event_id: "evt_legacy",
      subscription_id: "s",
      attempts: 4,
      claim_id: "existing-lock",
      status: "pending",
      response_code: 503,
      due_at: now + 600_000,
    });
    expect(await db.prepare("SELECT COUNT(*) n FROM mcp_event_deliveries").first("n")).toBe(1);
    await applyMigrations(db, (file) => file.startsWith("0074"));
    expect(await db.prepare("SELECT * FROM mcp_event_deliveries").first()).toMatchObject({
      event_id: "evt_legacy",
      claim_id: "existing-lock",
      attempts: 4,
    });
    await db
      .prepare(
        `INSERT INTO mcp_event_subscriptions(id,principal_id,project_id,event_name,target,
        secret_ciphertext,secret_digest,verified_at,expires_at,loop_interval_ms,loop_next_at)
        VALUES ('old_loop','owner','fixture','loop.tick','https://receiver.example.test/cb',
        'encrypted','digest',?,?,60000,?)`,
      )
      .bind(now, now + 86_400_000, now + 60_000)
      .run();
    await applyMigrations(db, (file) => file.startsWith("0075"));
    expect(
      await db.prepare("SELECT * FROM mcp_event_subscriptions WHERE id='old_loop'").first(),
    ).toMatchObject({
      project_id: null,
      loop_next_at: now + 60_000,
      secret_ciphertext: "encrypted",
    });
    expect(await db.prepare("SELECT * FROM mcp_event_deliveries").first()).toMatchObject({
      event_id: "evt_legacy",
      attempts: 4,
      claim_id: "existing-lock",
    });
    expect(await db.prepare("PRAGMA foreign_key_check").all()).toMatchObject({ results: [] });
    await db.prepare("DELETE FROM mcp_event_subscriptions WHERE id='s'").run();
    expect(await db.prepare("SELECT COUNT(*) n FROM mcp_event_deliveries").first("n")).toBe(0);
  } finally {
    await mf.dispose();
  }
});
