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

  it("GET /v1/agenda?refs= は ref が一致する agenda だけを、全件と同じ順で返す", async () => {
    const refs = ["u1960", "u1964", "u1996", "u-none"];
    const got = ((await req(`/v1/agenda?refs=${refs.join(",")}`)).items as { id: string }[]).map(
      (a) => a.id,
    );
    const all = (await req("/v1/agenda")).items as { id: string; ref: string | null }[];
    expect(got).toEqual(all.filter((a) => a.ref && refs.includes(a.ref)).map((a) => a.id));
    expect(got.length).toBeGreaterThan(0);
    expect((await req("/v1/agenda?refs=")).items).toEqual([]);
  });

  it("GET /v1/utterances?since= は created_at が since 以降の発言だけを返す", async () => {
    const since = "2026-12-03T03:00:00.000Z";
    const got = (await req(`/v1/utterances?classification=instruction&since=${since}`)).items as {
      id: string;
    }[];
    const all = (await req("/v1/utterances?classification=instruction")).items as {
      id: string;
      created_at: string;
    }[];
    expect(got.map((u) => u.id)).toEqual(all.filter((u) => u.created_at >= since).map((u) => u.id));
    expect(got.length).toBeGreaterThan(0);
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

describe("古い会話のページ (Console が会話を遡るときに読む)", () => {
  it("conversationBefore は created_at の索引で範囲を引き、1ページの rows_read が limit の約2倍に収まる", async () => {
    const head = await raw
      .prepare("SELECT id, created_at FROM console_messages WHERE id = 'cm200'")
      .first<{ id: string; created_at: string }>();
    rec.reset();
    const page = await createConsoleService(env.DB).conversationBefore(
      { created_at: head?.created_at ?? "", id: head?.id ?? "" },
      50,
    );
    expect(page.items.length).toBe(50);
    const selects = rec.records.filter(
      (r) => r.sql.includes("FROM console_messages") || r.sql.includes("FROM console_replies"),
    );
    expect(selects.length).toBe(2);
    for (const sel of selects) {
      // limit+1 行を索引と表から1回ずつ読む (最新の50件を引く snapshot の問い合わせも約100行)
      expect(sel.rowsRead).toBeLessThanOrEqual(110);
      const plan = await queryPlan(raw, sel.sql, sel.binds);
      expect(plan).toMatch(
        /SEARCH console_(messages|replies) USING INDEX console_(messages|replies)_created \(created_at<\?\)/,
      );
      expect(plan).not.toMatch(/SCAN console_/);
    }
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

describe("最新の dreaming の提案 (整理役の見回りが2分ごとに読む)", () => {
  it("GET /v1/dreaming/latest は artifacts_kind_created で1行だけ読み、一番新しい提案を返す", async () => {
    const stmts = Array.from({ length: 60 }, (_, i) => {
      const ts = new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString();
      return raw
        .prepare(
          "INSERT INTO artifacts (id, task_id, lease_id, kind, ref, state, data, created_at, updated_at) VALUES (?, NULL, NULL, 'dreaming_proposal', ?, 'done', '{}', ?, ?)",
        )
        .bind(`dr${i}`, `dreaming:${ts.slice(0, 10)}`, ts, ts);
    });
    await raw.batch(stmts);
    rec.reset();
    const out = (await req("/v1/dreaming/latest")) as { latest: { ref: string } | null };
    expect(out.latest?.ref).toBe("dreaming:2026-03-01");
    const sel = rec.records.find((r) => r.sql.includes("FROM artifacts"));
    expect(sel?.rowsRead ?? 99).toBeLessThanOrEqual(2);
    const plan = await queryPlan(raw, sel?.sql ?? "", sel?.binds ?? []);
    expect(plan).toContain("artifacts_kind_created");
  });
});

describe("Console の記憶の整理役の項目 (memoryData)", () => {
  it("organizer_run は artifacts_kind_created で読み、その後の記憶の数は memories_status_created で数える", async () => {
    // seed の記憶は 2026 年の日付なので、2099 年の整理より後に足したものは無い
    await raw
      .prepare(
        "INSERT INTO artifacts (id, task_id, lease_id, kind, ref, state, data, created_at, updated_at) VALUES ('or_future', NULL, NULL, 'organizer_run', 'organizer:2099-01-01T09:00', NULL, ?, '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z')",
      )
      .bind(JSON.stringify({ trigger: "now", changed: [{}], reviews: [] }))
      .run();
    rec.reset();
    const data = await createConsoleService(env.DB).memoryData();
    expect(data.organizer).toMatchObject({
      last_run_at: "2099-01-01T00:00:00.000Z",
      trigger: "now",
      changed: 1,
      reviews: 0,
      added_since: 0,
    });
    const run = rec.records.find((r) => r.sql.includes("organizer_run"));
    expect(run?.rowsRead ?? 99).toBeLessThanOrEqual(2);
    expect(await queryPlan(raw, run?.sql ?? "", run?.binds ?? [])).toContain(
      "artifacts_kind_created",
    );
    const count = rec.records.find((r) => r.sql.includes("COUNT(*)"));
    const plan = await queryPlan(raw, count?.sql ?? "", count?.binds ?? []);
    expect(plan).toContain("memories_status_created");
    expect(plan).not.toContain("SCAN memories");
    // 数える問い合わせが1回で読む行数 (索引の範囲だけ)
    expect(count?.rowsRead ?? 99).toBeLessThanOrEqual(5);
    // 後のテストが読む「最新の organizer_run」を変えないよう、入れた行は消して戻す
    await raw.prepare("DELETE FROM artifacts WHERE id = 'or_future'").run();
  });
});

describe("最新の整理役の記録 (整理役が前回の時刻を読む)", () => {
  it("GET /v1/artifacts?kind=organizer_run&order=created&limit=1 は artifacts_kind_created で1行だけ読む", async () => {
    const stmts = Array.from({ length: 60 }, (_, i) => {
      const ts = new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString();
      return raw
        .prepare(
          "INSERT INTO artifacts (id, task_id, lease_id, kind, ref, state, data, created_at, updated_at) VALUES (?, NULL, NULL, 'organizer_run', ?, NULL, '{}', ?, ?)",
        )
        .bind(`or${i}`, `organizer:${ts.slice(0, 10)}T09:00`, ts, ts);
    });
    await raw.batch(stmts);
    rec.reset();
    const out = (await req("/v1/artifacts?kind=organizer_run&order=created&limit=1")) as {
      items: { ref: string }[];
    };
    expect(out.items.map((a) => a.ref)).toEqual(["organizer:2026-03-01T09:00"]);
    const sel = rec.records.find((r) => r.sql.includes("FROM artifacts"));
    expect(sel?.rowsRead ?? 99).toBeLessThanOrEqual(2);
    const plan = await queryPlan(raw, sel?.sql ?? "", sel?.binds ?? []);
    expect(plan).toContain("artifacts_kind_created");
  });
});
