import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createConsoleService } from "../src/console-service.js";
import type { Env } from "../src/env.js";
import { reconcilePrs } from "../src/routes/github.js";
import { wrapD1Database } from "./d1-limit.js";
import { seedRealistic } from "./read-cost-seed.js";
import { type Recorder, applyMigrations, queryPlan, recordReads } from "./read-cost.js";

const TOKEN = "t";
let mf: Miniflare;
let raw: D1Database;
let rec: Recorder;
let env: Env;
const app = createApp();

async function req(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${TOKEN}`);
  if (init.body) headers.set("Content-Type", "application/json");
  const res = await app.request(path, { ...init, headers }, env);
  return res.json() as Promise<Record<string, unknown>>;
}

const ids = async (sql: string, ...binds: unknown[]) =>
  (
    await raw
      .prepare(sql)
      .bind(...binds)
      .all<{ id: string }>()
  ).results.map((r) => r.id);

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "read-cost-test" },
  });
  raw = await mf.getD1Database("DB");
  await applyMigrations(raw);
  await seedRealistic(raw);
  // 状態ラベルは自由なので、done / cancelled の前後に並ぶラベルと、state の無い・閉じた PR も混ぜる
  await raw.batch([
    raw.prepare("UPDATE tasks SET status = 'blocked' WHERE id = 't140'"),
    raw.prepare("UPDATE tasks SET status = 'dormant' WHERE id = 't141'"),
    raw.prepare("UPDATE tasks SET status = 'zzz' WHERE id = 't142'"),
    raw.prepare("UPDATE artifacts SET state = NULL WHERE id = 'ar050'"),
    raw.prepare("UPDATE artifacts SET state = 'closed' WHERE id = 'ar051'"),
    raw.prepare("UPDATE artifacts SET state = 'draft' WHERE id = 'ar052'"),
  ]);
  rec = recordReads(wrapD1Database(raw));
  env = { DB: rec.db, HUB_TOKEN: TOKEN } as Env;
}, 60_000);

afterAll(async () => {
  await mf.dispose();
});

describe("読み取り行数を抑えた問い合わせが、直す前と同じ中身を返す", () => {
  it("終わっていないタスク (Console の tasks) は NOT IN の形と同じ行を同じ順で返す", async () => {
    const got = (await createConsoleService(env.DB).tasks()).map((t) => t.id);
    const want = await ids(
      "SELECT id FROM tasks WHERE status NOT IN ('done', 'cancelled') OR id IN (SELECT task_id FROM leases WHERE status = 'active' AND task_id IS NOT NULL) ORDER BY updated_at DESC",
    );
    expect(got).toEqual(want);
    expect(got).toEqual(expect.arrayContaining(["t040", "t140", "t141", "t142"]));
  });

  it("開いている PR は COALESCE(state, 'open') NOT IN の形と同じ行を同じ順で返す", async () => {
    const got = (await createConsoleService(env.DB).prs()).map((p) => p.id);
    const want = await ids(
      "SELECT id FROM artifacts WHERE kind = 'pr' AND COALESCE(state, 'open') NOT IN ('merged', 'closed') ORDER BY updated_at DESC",
    );
    expect(got).toEqual(want);
    expect(got).toEqual(expect.arrayContaining(["ar050", "ar052"]));
    expect(got).not.toContain("ar051");
  });

  it("状態ごとのタスク数は、作成・状態の変更・削除の後も GROUP BY で数えた値と同じ", async () => {
    const counted = async () =>
      Object.fromEntries(
        (
          await raw
            .prepare("SELECT status, COUNT(*) AS n FROM tasks GROUP BY status")
            .all<{ status: string; n: number }>()
        ).results.map((r) => [r.status, r.n]),
      );
    expect((await req("/v1/summary")).tasks_by_status).toEqual(await counted());
    const created = (await req("/v1/tasks", {
      method: "POST",
      body: JSON.stringify({ title: "件数の確かめ" }),
    })) as { id: string };
    const ts = "2026-12-04T00:00:00.000Z";
    await raw.batch([
      raw.prepare("UPDATE tasks SET status = 'rare_label' WHERE id = ?").bind(created.id),
      raw.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").bind(created.id),
      raw.prepare("UPDATE tasks SET title = '題だけ変える' WHERE id = 't000'"),
      raw
        .prepare(
          "INSERT INTO tasks (id, title, status, created_at, updated_at) VALUES ('t-removed', '消すタスク', 'zzz_removed', ?, ?)",
        )
        .bind(ts, ts),
      raw.prepare("DELETE FROM tasks WHERE id = 't-removed'"),
    ]);
    const after = (await req("/v1/summary")).tasks_by_status as Record<string, number>;
    expect(after).toEqual(await counted());
    expect(after.zzz_removed).toBeUndefined();
    expect(after.rare_label).toBeUndefined();
  });

  it("lease の最新の worker.status は seq の一番新しい出来事を返す", async () => {
    const leases = await createConsoleService(env.DB).leases();
    expect(leases.length).toBeGreaterThan(0);
    for (const l of leases) {
      const latest = await raw
        .prepare(
          "SELECT created_at FROM events WHERE lease_id = ? AND type = 'worker.status' ORDER BY seq DESC LIMIT 1",
        )
        .bind(l.id)
        .first<{ created_at: string }>();
      expect(l.latest_worker_status_at).toBe(latest?.created_at ?? null);
    }
  });
});

describe("snapshot の読み取り行数", () => {
  it("本番に近い件数で、snapshot 1回の rows_read が 800 を超えない (直す前は 2470)", async () => {
    rec.reset();
    await createConsoleService(env.DB).snapshot();
    const total = rec.records.reduce((n, r) => n + r.rowsRead, 0);
    expect(total).toBeLessThan(800);
  });
});

describe("PR の突き合わせ (reconcilePrs) の読み取り行数", () => {
  it("開いている PR を artifacts_kind_state の範囲で読み、1回の rows_read が 40 を超えない", async () => {
    rec.reset();
    const calls: string[] = [];
    const fetchFn = async (url: string): Promise<Response> => {
      calls.push(url);
      return new Response("{}", { status: 404 });
    };
    // App が未設定なら GitHub は呼ばない。読み取りだけを測る
    await reconcilePrs(env, fetchFn);
    const selects = rec.records.filter((r) => r.sql.includes("FROM artifacts"));
    expect(selects.length).toBe(1);
    const sel = selects[0];
    expect(sel?.rowsRead ?? 0).toBeLessThan(40);
    const plan = await queryPlan(raw, sel?.sql ?? "", sel?.binds ?? []);
    expect(plan).toContain("artifacts_kind_state");
    expect(plan).not.toMatch(/SCAN artifacts(?! USING)/);
    expect(calls).toEqual([]);
  });
});

describe("索引で引く問い合わせの読み取り行数", () => {
  it("PR の head_sha と repo の CI 有無は、PR 全件を読まずに引ける", async () => {
    await raw
      .prepare(
        `UPDATE artifacts SET data = json_object('repo', 'sample-team/quartetto',
           'head_sha', 'sha-' || id, 'ci', 'passed') WHERE kind = 'pr'`,
      )
      .run();
    const byHead =
      "SELECT ref FROM artifacts WHERE kind = 'pr' AND json_extract(data, '$.head_sha') = ? AND json_extract(data, '$.repo') = ? AND state NOT IN ('merged', 'closed')";
    rec.reset();
    const found = await rec.db.prepare(byHead).bind("sha-ar095", "sample-team/quartetto").all();
    expect(found.results).toHaveLength(1);
    expect(rec.records[0]?.rowsRead ?? Number.POSITIVE_INFINITY).toBeLessThan(10);
    expect(await queryPlan(raw, byHead, ["sha-ar095", "sample-team/quartetto"])).toContain(
      "artifacts_pr_head_sha",
    );
    const byRepo =
      "SELECT 1 AS one FROM artifacts WHERE kind = 'pr' AND json_extract(data, '$.repo') = ? AND json_extract(data, '$.ci') IN ('passed', 'failed') LIMIT 1";
    rec.reset();
    await rec.db.prepare(byRepo).bind("no-such/repo").all();
    expect(rec.records[0]?.rowsRead ?? Number.POSITIVE_INFINITY).toBeLessThan(10);
    expect(await queryPlan(raw, byRepo, ["no-such/repo"])).toContain("artifacts_pr_repo_ci");
  });

  it("再起動の poll は、履歴が増えても host_restarts 全体を読まない", async () => {
    await raw
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 199)
         INSERT INTO host_restarts (id, client_id, mcp_owner, request_id, host_id, target, status, created_at, updated_at)
         SELECT 'rst-' || i, 'c', 'o', 'req-' || i, 'host-a', 'runner', 'succeeded',
                '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z' FROM n`,
      )
      .run();
    const next =
      "SELECT id,target FROM host_restarts WHERE host_id=? AND status='pending' ORDER BY created_at LIMIT 1";
    rec.reset();
    await rec.db.prepare(next).bind("host-a").all();
    expect(rec.records[0]?.rowsRead ?? Number.POSITIVE_INFINITY).toBeLessThan(10);
    expect(await queryPlan(raw, next, ["host-a"])).toContain("host_restarts_open");
  });
});
