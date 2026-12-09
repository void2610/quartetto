import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createConsoleService } from "../src/console-service.js";
import { wrapD1Database } from "./d1-limit.js";
import { seedRealistic } from "./read-cost-seed.js";
import { type Recorder, applyMigrations, queryPlan, recordReads } from "./read-cost.js";

// 成果物の画面と作業カードの成果物 (docs/design/console の Artifacts・ChatArtifacts)
let mf: Miniflare;
let raw: D1Database;
let rec: Recorder;

const at = (minutes: number) =>
  new Date(Date.parse("2026-12-08T00:00:00.000Z") + minutes * 60_000).toISOString();

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "console-artifacts-test" },
  });
  raw = await mf.getD1Database("DB");
  await applyMigrations(raw);
  await seedRealistic(raw);
  // 種データの active な lease は t000・t001・t002・t040。t000 に人間向けの成果物を足し、機械の記録も混ぜる
  const add = (
    id: string,
    taskId: string | null,
    leaseId: string | null,
    kind: string,
    ref: string,
    data: Record<string, unknown>,
    minutes: number,
    state: string | null = null,
  ) =>
    raw
      .prepare(
        "INSERT INTO artifacts (id, task_id, lease_id, kind, ref, state, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(id, taskId, leaseId, kind, ref, state, JSON.stringify(data), at(minutes), at(minutes));
  await raw.batch([
    add("x1", "t000", "l196", "doc", "https://claude.ai/artifact/a1", { title: "比べた表" }, 10),
    add(
      "x2",
      "t000",
      "l196",
      "commit",
      "https://github.com/sample-team/quartetto/commit/709f0af262e9",
      { message: "fix: 直す\n\n本文" },
      20,
    ),
    add("x3", "t000", "l196", "url", "https://muse.ai/files/r.html", {}, 30),
    add(
      "x4",
      "t000",
      "l196",
      "pr",
      "sample-team/quartetto#900",
      { title: "PR の題", body: "長い本文".repeat(200) },
      40,
      "merged",
    ),
    add("x5", "t000", null, "verify_check", "sample-team/quartetto@709f0af", {}, 50),
    add("x6", null, null, "organizer_run", "organizer:2026-12-08T09:00", {}, 60),
  ]);
  rec = recordReads(wrapD1Database(raw));
}, 60_000);

afterAll(async () => {
  await mf.dispose();
});

describe("作業カードの成果物 (snapshot の lease)", () => {
  it("タスクの人間向けの成果物を新しい順に3件と総数で載せ、機械の記録と PR の本文は渡さない", async () => {
    const leases = await createConsoleService(rec.db).leases();
    const card = leases.find((l) => l.task_id === "t000");
    expect(card?.artifact_total).toBe(5); // 種の ar000 (doc) と x1〜x4
    expect(card?.artifacts?.map((a) => a.id)).toEqual(["x4", "x3", "x2"]);
    expect(card?.artifacts?.[0]).toEqual({
      id: "x4",
      task_id: "t000",
      lease_id: "l196",
      kind: "pr",
      ref: "sample-team/quartetto#900",
      state: "merged",
      title: "PR の題",
      created_at: at(40),
    });
    expect(card?.artifacts?.[2]?.title).toBe("fix: 直す");
    expect(card?.artifacts?.[1]?.title).toBeNull();
  });

  it("タスクの成果物は artifacts_task の索引で読み、snapshot 1回の rows_read が 800 を超えない", async () => {
    rec.reset();
    await createConsoleService(rec.db).snapshot();
    const total = rec.records.reduce((n, r) => n + r.rowsRead, 0);
    expect(total).toBeLessThan(800);
    const sel = rec.records.find((r) => r.sql.includes("json_each") && r.sql.includes("artifacts"));
    expect(sel?.rowsRead ?? 99).toBeLessThanOrEqual(30);
    const plan = await queryPlan(raw, sel?.sql ?? "", sel?.binds ?? []);
    expect(plan).toContain("artifacts_task");
  });
});

describe("成果物の画面 (artifacts)", () => {
  it("まとまりの kind だけを作った順の新しい順に返し、タスクの題・プロジェクト・実行先を付ける", async () => {
    const page = await createConsoleService(rec.db).artifacts({ group: "report" });
    expect(page.items.slice(0, 2).map((a) => a.id)).toEqual(["x3", "x1"]);
    expect(page.items.every((a) => ["doc", "url", "file"].includes(a.kind))).toBe(true);
    expect(page.items[1]).toMatchObject({
      title: "比べた表",
      task_title: "タスク 0",
      project_id: "p0",
      executor_name: "exec 4",
    });
    // 種の doc 50 件と x1・x3、PR 100 件と x4、コミットは x2 だけ
    expect(page.counts).toEqual({ report: 52, pr: 101, commit: 1 });
  });

  it("続きは created_at と id の位置から読み、重ならず抜けない。件数は最初のページだけに付く", async () => {
    const svc = createConsoleService(rec.db);
    const seen: string[] = [];
    let cursor = null as Parameters<typeof svc.artifacts>[0]["cursor"];
    for (let i = 0; i < 5; i++) {
      const page = await svc.artifacts({ group: "pr", cursor });
      if (i > 0) expect(page.counts).toBeNull();
      seen.push(...page.items.map((a) => a.id));
      cursor = page.next_cursor;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(101);
    expect(new Set(seen).size).toBe(101);
    expect(seen[0]).toBe("x4");
  });

  it("プロジェクトで絞ると、そのプロジェクトのタスクの成果物と件数だけになる", async () => {
    const page = await createConsoleService(rec.db).artifacts({ group: "pr", project_id: "p0" });
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items.every((a) => a.project_id === "p0")).toBe(true);
    expect(page.counts?.commit).toBe(1);
    expect(page.counts?.pr).toBe(page.items.length);
  });

  it("1ページは kind の索引で選んでから結び、rows_read がページの行数の約5倍に収まる", async () => {
    rec.reset();
    const page = await createConsoleService(rec.db).artifacts({ group: "pr" });
    expect(page.items).toHaveLength(30);
    const list = rec.records.find((r) => r.sql.includes("LEFT JOIN executors"));
    expect(list?.rowsRead ?? 999).toBeLessThanOrEqual(31 * 5 + 5);
    const plan = await queryPlan(raw, list?.sql ?? "", list?.binds ?? []);
    expect(plan).toContain("artifacts_kind_created");
    expect(plan).not.toMatch(/SCAN artifacts(?! USING)/);
    const count = rec.records.find((r) => r.sql.includes("COUNT(*)"));
    expect(await queryPlan(raw, count?.sql ?? "", count?.binds ?? [])).toContain("COVERING INDEX");
  });
});
