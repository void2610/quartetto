import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyMigrations } from "./read-cost.js";

// 案A の段2 (migration 0042): 影の行の値を agents へ寄せ、提供元を providers へ移す。
// 本番と同じ形の行を種にし、foreign_keys = 1 で当てる
const TS = "2026-12-01T00:00:00.000Z";
const q = (v: string | null) => (v === null ? "NULL" : `'${v}'`);
const json = (v: unknown) => q(JSON.stringify(v));

describe("migration 0042 (寄せと providers 表)", () => {
  let mf: Miniflare;
  let db: D1Database;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { async fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "migration-0042-test" },
    });
    db = await mf.getD1Database("DB");
    await applyMigrations(db, (f) => f < "0042");
    await db.prepare("PRAGMA foreign_keys = 1").run();
    const agent = (
      id: string,
      kind: string,
      pool: string | null,
      max: number | null,
      config: Record<string, unknown>,
      sort: number,
      enabled = 1,
    ) =>
      `INSERT INTO agents (id, kind, name, pool_id, needs, abilities, max_concurrency, config, enabled, sort_order, created_at, updated_at)
       VALUES ('${id}', '${kind}', '${id}', ${q(pool)}, '[]', '["coding"]', ${max ?? "NULL"}, ${json(config)}, ${enabled}, ${sort}, '${TS}', '${TS}')`;
    const shadow = (
      id: string,
      kind: string,
      pool: string | null,
      max: number | null,
      sort: number,
      enabled = 1,
      agentId: string | null = id,
    ) =>
      `INSERT INTO executors (id, kind, name, pool_id, capabilities, max_concurrency, config, enabled, sort_order, agent_id, host_id, created_at, updated_at)
       VALUES ('${id}', '${kind}', '${id}', ${q(pool)}, '["coding"]', ${max ?? "NULL"}, '{"one_lease_per_project":false}', ${enabled}, ${sort}, ${q(agentId)}, NULL, '${TS}', '${TS}')`;
    const rows = [
      `INSERT INTO projects (id, name, repo, config, created_at, updated_at) VALUES ('game', 'Game', NULL, '{}', '${TS}', '${TS}')`,
      ...["claude-subscription", "muse-subscription", "claude-api"].map(
        (id) =>
          `INSERT INTO pools (id, capacity, paused_until, created_at, updated_at) VALUES ('${id}', NULL, NULL, '${TS}', '${TS}')`,
      ),
      `INSERT INTO hosts (id, name, start, labels, max_concurrency, one_lease_per_project, access_policy, config, enabled, sort_order, created_at, updated_at)
       VALUES ('mac-a', 'mac-a', 'relay', '["os:macos","tool:claude","reach:ssh"]', NULL, 0, NULL, '{"ssh_host":"mac-a","platform":"darwin","repo_root":"~/src"}', 1, 10, '${TS}', '${TS}')`,
      agent("conductor", "conductor", "claude-subscription", null, { relay_host: "mac-a" }, 5),
      agent("muse", "muse", "muse-subscription", null, { control_host: "mac-a" }, 10),
      agent(
        "claude-api",
        "claude-api",
        "claude-api",
        1,
        { api_key_file: "~/.config/claude-sdk-chat/config.json", cli_path: "claude", model: null },
        30,
      ),
      agent(
        "claude-api-tokenharbor",
        "claude-api",
        null,
        1,
        {
          api_key_file: "~/.config/quartetto/keys/tokenharbor",
          cli_path: "claude",
          model: "th/model",
          base_url: "https://example.com/th",
          auth_env: "ANTHROPIC_AUTH_TOKEN",
        },
        31,
      ),
      agent(
        "claude-api-openrouter",
        "claude-api",
        null,
        1,
        {
          api_key_file: "~/.config/quartetto/keys/openrouter",
          cli_path: "claude",
          model: "or/model",
          base_url: "https://example.com/or",
          auth_env: "ANTHROPIC_AUTH_TOKEN",
        },
        33,
      ),
      // 影の行が使わないになっているエージェントと、影の行の無いエージェント
      agent("antigravity", "antigravity", null, null, { cli_path: "agy", model: null }, 32),
      agent("codex", "codex", null, null, { cli_path: "codex", model: null }, 40),
      shadow("conductor", "conductor", null, null, 5),
      shadow("muse", "muse", null, null, 10),
      shadow("claude-api", "claude-api", "claude-api", 1, 30),
      shadow("claude-api-tokenharbor", "claude-api", null, 1, 31),
      shadow("claude-api-openrouter", "claude-api", null, 1, 33),
      shadow("antigravity", "antigravity", null, null, 32, 0),
      // agent の無い影の行 (古い形)
      shadow("legacy", "claude-local", "claude-subscription", 2, 50, 1, null),
      `INSERT INTO leases (id, executor_id, agent_id, host_id, project_id, status, acquired_at, updated_at)
       VALUES ('lse_00000000000000c1', 'claude-api-tokenharbor', 'claude-api-tokenharbor', 'mac-a', 'game', 'active', '${TS}', '${TS}')`,
      `INSERT INTO leases (id, executor_id, agent_id, host_id, project_id, status, acquired_at, updated_at, released_at)
       VALUES ('lse_00000000000000c2', 'claude-api', 'claude-api', 'mac-a', 'game', 'released', '${TS}', '${TS}', '${TS}')`,
      // agent_id / host_id の無い古い lease
      `INSERT INTO leases (id, executor_id, agent_id, host_id, project_id, status, acquired_at, updated_at)
       VALUES ('lse_00000000000000c3', 'muse', NULL, NULL, 'game', 'active', '${TS}', '${TS}')`,
    ];
    for (const sql of rows) await db.prepare(sql).run();
    await applyMigrations(db, (f) => f.startsWith("0042"));
  });

  afterAll(async () => {
    await mf.dispose();
  });

  const row = async (table: string, id: string) =>
    db.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first<Record<string, unknown>>();

  it("提供元が providers の行になり、枠と上限は提供先ごとに移る", async () => {
    const { results } = await db
      .prepare(
        "SELECT id, pool_id, base_url, auth_env, api_key_file, model, max_concurrency, enabled, sort_order FROM providers ORDER BY sort_order",
      )
      .all<Record<string, unknown>>();
    expect(results).toEqual([
      {
        id: "anthropic",
        pool_id: "claude-api",
        base_url: null,
        auth_env: "ANTHROPIC_API_KEY",
        api_key_file: "~/.config/claude-sdk-chat/config.json",
        model: null,
        max_concurrency: 1,
        enabled: 1,
        sort_order: 10,
      },
      {
        id: "tokenharbor",
        pool_id: null,
        base_url: "https://example.com/th",
        auth_env: "ANTHROPIC_AUTH_TOKEN",
        api_key_file: "~/.config/quartetto/keys/tokenharbor",
        model: "th/model",
        max_concurrency: 1,
        enabled: 1,
        sort_order: 20,
      },
      {
        id: "openrouter",
        pool_id: null,
        base_url: "https://example.com/or",
        auth_env: "ANTHROPIC_AUTH_TOKEN",
        api_key_file: "~/.config/quartetto/keys/openrouter",
        model: "or/model",
        max_concurrency: 1,
        enabled: 1,
        sort_order: 30,
      },
    ]);
  });

  it("影の行の pool が null でもエージェント側の枠は残り、enabled は AND になる", async () => {
    expect((await row("agents", "muse"))?.pool_id).toBe("muse-subscription");
    expect((await row("agents", "conductor"))?.pool_id).toBe("claude-subscription");
    expect((await row("agents", "antigravity"))?.enabled).toBe(0);
    // 影の行の無いエージェントは使えるまま
    expect((await row("agents", "codex"))?.enabled).toBe(1);
  });

  it("agent の無い影の行はエージェントの行になる", async () => {
    const legacy = await row("agents", "legacy");
    expect(legacy?.kind).toBe("claude");
    expect(legacy?.pool_id).toBe("claude-subscription");
    expect((await row("executors", "legacy"))?.agent_id).toBe("legacy");
  });

  it("lease の提供先が残り、エージェントは claude-api に寄る。古い lease の agent も埋まる", async () => {
    const token = await row("leases", "lse_00000000000000c1");
    expect([token?.agent_id, token?.provider_id]).toEqual(["claude-api", "tokenharbor"]);
    const anthropic = await row("leases", "lse_00000000000000c2");
    expect([anthropic?.agent_id, anthropic?.provider_id]).toEqual(["claude-api", "anthropic"]);
    expect((await row("leases", "lse_00000000000000c3"))?.agent_id).toBe("muse");
  });

  it("提供元エージェントと影の行はまだ消えない (読む側は段3で切り替える)", async () => {
    expect(await row("agents", "claude-api-tokenharbor")).not.toBeNull();
    expect(await row("executors", "claude-api-tokenharbor")).not.toBeNull();
  });
});
