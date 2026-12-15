import { Miniflare } from "miniflare";
import { expect, it } from "vitest";
import { applyMigrations } from "./read-cost.js";

it("起動依頼の履歴と所有情報を保ち、再依頼では進行中の重複だけを拒否する", async () => {
  const mf = new Miniflare({
    modules: true,
    script: "export default {}",
    d1Databases: { DB: "dispatch-migration" },
  });
  try {
    const db = await mf.getD1Database("DB");
    await applyMigrations(db, (file) => file < "0059");
    await db
      .prepare(
        "INSERT INTO tasks(id,title,created_at,updated_at) VALUES ('one','調査','a','a'),('two','実装','b','b')",
      )
      .run();
    await db
      .prepare(`INSERT INTO worker_starts(request_id,task_id,input,status,reason,version,result,host_id,created_at,updated_at)
      VALUES ('first','one','{}','failed','試行',4,'{"exit":1}','desk','a','a'),
        ('second','two','{}','queued',NULL,0,NULL,NULL,'b','b')`)
      .run();
    await applyMigrations(db, (file) => file.startsWith("0059_"));
    expect(
      (await db.prepare("SELECT * FROM worker_starts ORDER BY request_id").all()).results,
    ).toMatchObject([
      {
        request_id: "first",
        task_id: "one",
        status: "failed",
        reason: "試行",
        host_id: "desk",
        version: 4,
        result: '{"exit":1}',
        control: null,
        previous_lease_id: null,
      },
      {
        request_id: "second",
        task_id: "two",
        status: "queued",
        version: 0,
        control: null,
        branch_override: null,
      },
    ]);
    const retry = (id: string, task: string) =>
      db
        .prepare(
          "INSERT INTO worker_starts(request_id,task_id,input,status,created_at,updated_at) VALUES (?,?,'{}','queued','c','c')",
        )
        .bind(id, task)
        .run();
    await retry("third", "one");
    for (const status of ["queued", "starting", "running", "held"]) {
      await db
        .prepare("UPDATE worker_starts SET status=? WHERE request_id='second'")
        .bind(status)
        .run();
      await expect(retry("fourth", "two")).rejects.toThrow(/UNIQUE/);
    }
    await db.prepare("UPDATE worker_starts SET status='finished' WHERE request_id='second'").run();
    await retry("fourth", "two");
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  } finally {
    await mf.dispose();
  }
});
