import { Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { applyMigrations, recordReads } from "./read-cost.js";

const TS = "2026-12-01T00:00:00.000Z";
let mf: Miniflare;
let db: D1Database;
let env: Env;
let recorder: ReturnType<typeof recordReads>;
const app = createApp();

async function seed() {
  await db.batch([
    db.prepare("DELETE FROM events"),
    db.prepare("DELETE FROM worker_starts"),
    db.prepare("DELETE FROM leases"),
    db.prepare("DELETE FROM tasks"),
    db.prepare("DELETE FROM projects"),
    db.prepare("DELETE FROM agents"),
    db.prepare("DELETE FROM hosts"),
  ]);
  await db.batch([
    db
      .prepare(
        "INSERT INTO projects(id,name,config,status,created_at,updated_at) VALUES('proj','P','{}','active',?,?)",
      )
      .bind(TS, TS),
    db
      .prepare(
        "INSERT INTO tasks(id,project_id,title,status,created_at,updated_at) VALUES('task','proj','T','in_progress',?,?)",
      )
      .bind(TS, TS),
    db
      .prepare(
        "INSERT INTO agents(id,kind,name,needs,abilities,config,enabled,sort_order,created_at,updated_at) VALUES('agent','codex','A','[]','[]','{}',1,1,?,?)",
      )
      .bind(TS, TS),
    db
      .prepare(
        "INSERT INTO hosts(id,name,start,labels,config,one_lease_per_project,enabled,sort_order,created_at,updated_at) VALUES('mac-a','H','relay','[]','{}',0,1,1,?,?)",
      )
      .bind(TS, TS),
    db
      .prepare(
        `INSERT INTO leases(id,project_id,task_id,status,external_ref,acquired_at,updated_at,activity_text,last_activity_at,agent_id,host_id)
         VALUES('lease','proj','task','active',?,?,?,'作業中',?,'agent','mac-a')`,
      )
      .bind(JSON.stringify({ run_dir: "/tmp/work", runner_request_id: "req" }), TS, TS, TS),
    db
      .prepare(
        `INSERT INTO worker_starts(request_id,task_id,input,status,version,host_id,lease_id,created_at,updated_at)
         VALUES('req','task',?,'running',3,'mac-a','lease',?,?)`,
      )
      .bind(
        JSON.stringify({
          request_id: "req",
          project_id: "proj",
          goal: "確認",
          acceptance: ["結果"],
        }),
        TS,
        TS,
      ),
  ]);
}

async function report(body: Record<string, unknown>) {
  recorder.reset();
  const res = await app.request(
    "/v1/runner/mac-a/req/report",
    {
      method: "POST",
      headers: { Authorization: "Bearer hub", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    env,
  );
  const rowsWritten = recorder.records.reduce((sum, r) => sum + r.rowsWritten, 0);
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
    rowsWritten,
  };
}

const base = { lease_id: "lease", external_ref: { run_dir: "/tmp/work" } };

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default {}",
    d1Databases: { DB: "runner-report-writes" },
  });
  db = await mf.getD1Database("DB");
  await applyMigrations(db);
  recorder = recordReads(db);
  env = { DB: recorder.db, HUB_TOKEN: "hub", START_RUNNER_HOST: "mac-a" } as Env;
}, 60_000);

afterAll(() => mf.dispose());

it("活動だけ・変化なし・状態の変化で rows_written を抑える", async () => {
  await seed();
  // 活動時刻だけが進む報告。leases の1行と、版の柵である worker_starts の行+queue索引だけ
  const activity = await report({
    ...base,
    version: 3,
    status: "running",
    activity: { activity_text: "作業中", last_activity_at: "2026-12-01T00:01:00.000Z" },
  });
  expect(activity.status).toBe(200);
  expect(activity.body.version).toBe(4);
  expect(activity.rowsWritten).toBe(3);

  // 何も変わらない報告は書かない。版も進めない
  const unchanged = await report({
    ...base,
    version: 4,
    status: "running",
    activity: { activity_text: "作業中", last_activity_at: "2026-12-01T00:01:00.000Z" },
  });
  expect(unchanged.status).toBe(200);
  expect(unchanged.body.version).toBe(4);
  expect(unchanged.rowsWritten).toBe(0);

  // 状態の変化は従来どおり記録する。変わらない列の索引は書き直さない
  const held = await report({
    ...base,
    version: 4,
    status: "held",
    reason: "入力待ち",
    result: { state: "needs_input" },
  });
  expect(held.status).toBe(200);
  expect(held.body).toMatchObject({ status: "held", version: 5 });
  // 出来事とタスク状態の再計算まで含めた実測。変更前は30行
  expect(held.rowsWritten).toBe(27);
});

it("変化なしの報告でも、所有者が変わっていれば stale_base を返す", async () => {
  await seed();
  await db
    .prepare("UPDATE worker_starts SET version=4,host_id='other' WHERE request_id='req'")
    .run();
  const stale = await report({
    ...base,
    version: 3,
    status: "running",
    activity: { activity_text: "作業中", last_activity_at: TS },
  });
  expect(stale.status).toBe(409);
});

it("取り消し中の変化なし報告は、生存の印として updated_at を進める", async () => {
  await seed();
  await db.prepare("UPDATE worker_starts SET control='cancel' WHERE request_id='req'").run();
  const res = await report({
    ...base,
    version: 3,
    status: "running",
    activity: { activity_text: "作業中", last_activity_at: TS },
  });
  expect(res.status).toBe(200);
  expect(res.body.version).toBe(4);
  expect(res.body.updated_at).not.toBe(TS);
});

it("書く物が無い報告でも、途中で版が変われば stale_base を返す", async () => {
  await seed();
  const original = env.DB;
  env.DB = new Proxy(original, {
    get(target, prop) {
      if (prop === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          await db.prepare("UPDATE worker_starts SET version=99 WHERE request_id='req'").run();
          return target.batch(stmts);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as D1Database;
  try {
    const res = await report({
      ...base,
      version: 3,
      status: "running",
      activity: { activity_text: "作業中", last_activity_at: TS },
    });
    expect(res.status).toBe(409);
  } finally {
    env.DB = original;
  }
});

it("停滞観測の変化なし報告は版を進め、再送を退ける", async () => {
  await seed();
  const body = {
    ...base,
    version: 3,
    status: "running",
    progress_observation: "confirmed_idle",
    activity: { activity_text: "作業中", last_activity_at: TS },
  };
  const first = await report(body);
  expect(first.status).toBe(200);
  expect(first.body.version).toBe(4);
  expect((await report(body)).status).toBe(409);
});
