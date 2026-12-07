import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyMigrations } from "./read-cost.js";

// 0023 は値の無い既存の行をこれまでの既定で埋め、memories を作り直して DEFAULT を外す。
// 本番 D1 と同じく foreign_keys = 1 で、子の表 (tasks・leases・supersedes) の参照を保ったまま通ることを確かめる
let mf: Miniflare;
let db: D1Database;
const TS = "2026-12-01T00:00:00.000Z";

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "quartetto-migration-0023-test" },
  });
  db = await mf.getD1Database("DB");
  await applyMigrations(db, (f) => f < "0023");
  await db.prepare("PRAGMA foreign_keys = 1").run();
  const rows = [
    // branch_policy も default_requires も無いプロジェクトと、direct を書いてあるプロジェクト
    `INSERT INTO projects (id, name, repo, config, created_at, updated_at, emoji, sort_order) VALUES ('old', 'Old', 'o/old', '{"ci_ignore_workflows":["x"]}', '${TS}', '${TS}', '🎮', 10)`,
    `INSERT INTO projects (id, name, repo, config, status, created_at, updated_at) VALUES ('direct', 'Direct', 'o/direct', '{"branch_policy":{"mode":"direct","base":"trunk"},"default_requires":["unity"]}', 'archived', '${TS}', '${TS}')`,
    `INSERT INTO pools (id, capacity, created_at, updated_at) VALUES ('pool', 2, '${TS}', '${TS}')`,
    `INSERT INTO executors (id, kind, name, pool_id, config, created_at, updated_at) VALUES ('mac-a-local', 'claude-local', 'mac-a', 'pool', '{"ssh_host":"mac-a"}', '${TS}', '${TS}')`,
    `INSERT INTO executors (id, kind, name, config, enabled, created_at, updated_at) VALUES ('win-a-local', 'claude-local', 'win-a', '{"ssh_host":"win-a","platform":"linux","repo_root":"~/src","one_lease_per_project":true}', 0, '${TS}', '${TS}')`,
    `INSERT INTO executors (id, kind, name, config, created_at, updated_at) VALUES ('muse', 'muse', 'Muse', '{}', '${TS}', '${TS}')`,
    `INSERT INTO executors (id, kind, name, config, created_at, updated_at) VALUES ('codex', 'codex', 'Codex', '{"ssh_host":"mac-b"}', '${TS}', '${TS}')`,
    `INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('tsk_0000000000000001', 'old', 't', '${TS}', '${TS}')`,
    `INSERT INTO leases (id, executor_id, project_id, task_id, acquired_at, updated_at) VALUES ('lse_0000000000000001', 'mac-a-local', 'old', 'tsk_0000000000000001', '${TS}', '${TS}')`,
    `INSERT INTO memories (id, scope, kind, content, source, source_kind, status, created_at, updated_at) VALUES ('mem_0000000000000001', 'global', 'fact', '古い事実', 'user', 'human', 'superseded', '${TS}', '${TS}')`,
    `INSERT INTO memories (id, scope, kind, content, source, source_kind, supersedes, created_at, updated_at) VALUES ('mem_0000000000000002', 'global', 'fact', '新しい事実', 'conductor', 'system', 'mem_0000000000000001', '${TS}', '${TS}')`,
  ];
  for (const sql of rows) await db.prepare(sql).run();
  await applyMigrations(db, (f) => f.startsWith("0023"));
});

afterAll(async () => {
  await mf.dispose();
});

const configOf = async (table: string, id: string): Promise<Record<string, unknown>> => {
  const row = await db.prepare(`SELECT config FROM ${table} WHERE id = ?`).bind(id).first<{
    config: string;
  }>();
  return JSON.parse(row?.config ?? "null");
};

describe("migration 0023 (既定を外す)", () => {
  it("projects の値の無い config を、これまでの既定 (PR・main・[]) で埋め、書いてある値は変えない", async () => {
    expect(await configOf("projects", "old")).toEqual({
      ci_ignore_workflows: ["x"],
      branch_policy: { mode: "pr", base: "main" },
      default_requires: [],
    });
    expect(await configOf("projects", "direct")).toEqual({
      branch_policy: { mode: "direct", base: "trunk" },
      default_requires: ["unity"],
    });
    const old = await db
      .prepare("SELECT status, emoji, sort_order FROM projects WHERE id = 'old'")
      .first();
    expect(old).toEqual({ status: "active", emoji: "🎮", sort_order: 10 });
    expect(
      await db.prepare("SELECT status FROM projects WHERE id = 'direct'").first("status"),
    ).toBe("archived");
  });

  it("executors の config を kind ごとのこれまでの既定で埋め、書いてある値は変えない", async () => {
    expect(await configOf("executors", "mac-a-local")).toEqual({
      ssh_host: "mac-a",
      platform: "darwin",
      repo_root: "~/Documents/GitHub",
      one_lease_per_project: false,
    });
    expect(await configOf("executors", "win-a-local")).toEqual({
      ssh_host: "win-a",
      platform: "linux",
      repo_root: "~/src",
      one_lease_per_project: true,
    });
    expect(await configOf("executors", "muse")).toEqual({
      ssh_host: "mac-a",
      repo_root: "~/Documents/GitHub",
      mac_access: null,
      one_lease_per_project: false,
    });
    expect(await configOf("executors", "codex")).toEqual({
      ssh_host: "mac-b",
      repo_root: "~/Documents/GitHub",
      cli_path: "codex",
      model: null,
      one_lease_per_project: false,
    });
    const localRow = await db
      .prepare("SELECT enabled, pool_id FROM executors WHERE id = 'mac-a-local'")
      .first();
    expect(localRow).toEqual({ enabled: 1, pool_id: "pool" });
    // 0022 のあとに作られて sort_order の無い行は、id の順で末尾に置かれる
    const order = await db
      .prepare("SELECT id, sort_order FROM executors ORDER BY sort_order")
      .all();
    expect(order.results).toEqual([
      { id: "codex", sort_order: 1000010 },
      { id: "mac-a-local", sort_order: 1000020 },
      { id: "muse", sort_order: 1000030 },
      { id: "win-a-local", sort_order: 1000040 },
    ]);
  });

  it("子の表の参照が残り、FK が新しい表に効く", async () => {
    const lease = await db
      .prepare(
        "SELECT l.id FROM leases l JOIN executors e ON e.id = l.executor_id JOIN projects p ON p.id = l.project_id",
      )
      .all();
    expect(lease.results).toHaveLength(1);
    const fk = await db.prepare("PRAGMA foreign_key_check").all();
    expect(fk.results).toEqual([]);
    await expect(
      db
        .prepare(
          `INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('tsk_0000000000000002', 'missing', 't', '${TS}', '${TS}')`,
        )
        .run(),
    ).rejects.toThrow();
  });

  it("memories の DEFAULT が外れ、source_kind を書かない INSERT は断られる", async () => {
    await expect(
      db
        .prepare(
          `INSERT INTO memories (id, scope, kind, content, source, created_at, updated_at) VALUES ('mem_0000000000000009', 'global', 'fact', 'x', 'user', '${TS}', '${TS}')`,
        )
        .run(),
    ).rejects.toThrow();
  });

  it("memories は supersedes と FTS を保つ", async () => {
    const m = await db
      .prepare("SELECT supersedes, source_kind FROM memories WHERE id = 'mem_0000000000000002'")
      .first();
    expect(m).toEqual({ supersedes: "mem_0000000000000001", source_kind: "system" });
    await db
      .prepare("UPDATE memories SET content = '書き換えた事実' WHERE id = 'mem_0000000000000002'")
      .run();
    const hit = await db
      .prepare(
        "SELECT m.id FROM memories_fts f JOIN memories m ON m.rowid = f.rowid WHERE memories_fts MATCH '書き換えた'",
      )
      .all();
    expect(hit.results).toEqual([{ id: "mem_0000000000000002" }]);
  });
});
