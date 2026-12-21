import { Miniflare } from "miniflare";
import { expect, it } from "vitest";
import { createConsoleService } from "../src/console-service.js";
import { recomputeTaskState } from "../src/task-state.js";
import { applyMigrations } from "./read-cost.js";

it("既存の作業・成果物・実行履歴を保ち、廃止した担当の占有と古い起動権限だけを解放する", async () => {
  const mf = new Miniflare({
    modules: true,
    script: "export default {}",
    d1Databases: { DB: "migration-0076" },
  });
  try {
    const db = await mf.getD1Database("DB");
    await applyMigrations(db, (f) => f < "0051");
    await db
      .prepare(
        `INSERT INTO projects(id,name,config,status,created_at,updated_at) VALUES('quartetto','Project','{"brief_rules":["custom"]}','active','','')`,
      )
      .run();
    await applyMigrations(db, (f) => f >= "0051" && f < "0076");
    const agent = db.prepare(
      `INSERT INTO agents(id,kind,name,needs,abilities,config,enabled,sort_order,created_at,updated_at) VALUES(?,?,?,'[]','[]','{}',1,1,'','')`,
    );
    const task = db.prepare(
      `INSERT INTO tasks(id,project_id,title,status,created_at,updated_at) VALUES(?,'quartetto','task',?,'','')`,
    );
    const lease = db.prepare(
      `INSERT INTO leases(id,agent_id,task_id,project_id,status,acquired_at,updated_at) VALUES(?,?,?,'quartetto',?,'','')`,
    );
    const key = db.prepare(
      `INSERT INTO connection_keys(id,role,device,invitation_expires_at,created_at) VALUES(?,?,'mac','2030-01-01','')`,
    );
    await db.batch([
      agent.bind("retired", "conductor", "Old"),
      agent.bind("worker", "codex", "Codex"),
      db.prepare("INSERT INTO primary_agent VALUES(1,'worker')"),
      task.bind("busy", "in_progress"),
      task.bind("orphan", "in_progress"),
      task.bind("done", "done"),
      lease.bind("a", "retired", "busy", "active"),
      lease.bind("b", "worker", "busy", "active"),
      lease.bind("c", "retired", "orphan", "active"),
      lease.bind("d", "retired", "done", "released"),
      db.prepare(
        "INSERT INTO artifacts(id,task_id,lease_id,kind,ref,data,created_at,updated_at) VALUES('doc','done','d','doc','https://example.com/report','{}','','')",
      ),
      db.prepare(`INSERT INTO events(task_id,lease_id,type,created_at)
        SELECT task_id,id,'lease.acquired','' FROM leases WHERE status='active'`),
      db.prepare(`INSERT INTO external_start_inbox(client_id,request_id,input,status,mcp_owner,created_at,updated_at) VALUES
        ('client','old','{}','pending',NULL,'',''),('client','owned','{}','pending','user','',''),('client','history','{}','accepted',NULL,'','')`),
      key.bind("old", "request"),
      key.bind("current", "runner"),
    ]);
    await applyMigrations(db, (f) => f.startsWith("0076"));
    expect(
      (
        await db
          .prepare("SELECT request_id,status FROM external_start_inbox ORDER BY request_id")
          .all()
      ).results,
    ).toEqual([
      { request_id: "history", status: "accepted" },
      { request_id: "old", status: "refused" },
      { request_id: "owned", status: "pending" },
    ]);
    expect(
      (
        await db
          .prepare("SELECT lease_id FROM events WHERE type='lease.released' ORDER BY lease_id")
          .all()
      ).results,
    ).toEqual([{ lease_id: "a" }, { lease_id: "c" }]);
    for (const id of ["orphan", "busy"]) await recomputeTaskState({ DB: db }, id);
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
    expect((await db.prepare("SELECT id,status FROM tasks ORDER BY id").all()).results).toEqual([
      { id: "busy", status: "in_progress" },
      { id: "done", status: "done" },
      { id: "orphan", status: "open" },
    ]);
    expect(await db.prepare("SELECT ref FROM artifacts WHERE id='doc'").first("ref")).toBe(
      "https://example.com/report",
    );
    expect(await db.prepare("SELECT COUNT(*) n FROM retired_lease_agents").first("n")).toBe(3);
    expect(
      await db.prepare("SELECT release_reason FROM leases WHERE id='d'").first("release_reason"),
    ).toBeNull();
    expect(
      (await db.prepare("SELECT id FROM connection_keys WHERE revoked_at IS NULL").all()).results,
    ).toEqual([{ id: "current" }]);
    expect((await db.prepare("SELECT id,is_primary FROM dispatch_agents").all()).results).toEqual([
      { id: "worker", is_primary: 1 },
    ]);
    const overview = await createConsoleService(db).snapshot();
    expect(overview.leases.map((l) => l.id)).toEqual(["b"]);
    expect(overview.agents?.map((a) => a.id)).toEqual(["worker"]);
    expect(
      await db
        .prepare(
          "SELECT json_extract(config,'$.brief_rules[0]') AS original FROM projects WHERE id='quartetto'",
        )
        .first("original"),
    ).toBe("custom");
    expect(
      await db.prepare("SELECT config FROM projects WHERE id='quartetto'").first("config"),
    ).not.toMatch(/conductor/i);
  } finally {
    await mf.dispose();
  }
}, 30000);
