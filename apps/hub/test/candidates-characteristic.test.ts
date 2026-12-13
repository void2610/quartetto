import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { settingsActions } from "../src/console-settings.js";
import type { Env } from "../src/env.js";
import { applyMigrations } from "./read-cost.js";

// 案A (executors の影の行を消し、提供元を providers に載せる) の特性テスト。
// 本番と同じ形の行 (エージェント・影の行・台・枠) を migration 0043 より前の状態で種にし、
// 0043 以降の migration を当ててから候補と lease 取得を確かめる。
// 段3 の後は「提供先の優先が台より先 (提供先はすべて Claude API エージェントの位置に並ぶ)」
// という 1 点の期待値だけを書き換えて通す。
const TOKEN = "test-token";
const TS = "2026-12-01T00:00:00.000Z";
const app = createApp();

// biome-ignore lint/suspicious/noExplicitAny: 応答の形をテストごとに読むため
type Body = any;

const q = (v: string | null) => (v === null ? "NULL" : `'${v.replaceAll("'", "''")}'`);
const json = (v: unknown) => q(JSON.stringify(v));

describe("配り先の特性 (案A の段1)", () => {
  let mf: Miniflare;
  let db: D1Database;
  let env: Env;
  let hasProviders = false;
  let legacyProviderAgents = false;

  const req = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${TOKEN}`);
    if (init.body) headers.set("Content-Type", "application/json");
    const res = await app.request(path, { ...init, headers }, env);
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as Body };
  };
  const post = (path: string, body: unknown) =>
    req(path, { method: "POST", body: JSON.stringify(body) });

  const candidates = async (requires = "coding"): Promise<Body[]> => {
    const res = await req(`/v1/candidates?project_id=game&requires=${requires}`);
    expect(res.status).toBe(200);
    return res.body.candidates as Body[];
  };
  const label = (c: Body) =>
    c.provider_id
      ? c.provider_id === "anthropic"
        ? "claude-api"
        : `claude-api-${c.provider_id}`
      : c.agent_id;
  const seq = (list: Body[]) => list.map((c) => `${label(c)}@${c.host_id ?? "-"}`);
  const find = (list: Body[], agentId: string, hostId: string | null) =>
    list.find((c) => label(c) === agentId && c.host_id === hostId);

  /** active な lease を直接置く。提供元の lease は、providers 表があれば提供先で数える形に寄せる */
  const insertLease = async (
    id: string,
    agentId: string,
    hostId: string | null,
    projectId: string,
  ) => {
    const providerOf: Record<string, string> = {
      "claude-api": "anthropic",
      "claude-api-tokenharbor": "tokenharbor",
      "claude-api-openrouter": "openrouter",
      "claude-api-zai": "zai",
    };
    const provider = providerOf[agentId];
    await db
      .prepare(
        `INSERT INTO leases (id, agent_id, provider_id, host_id, project_id, status, acquired_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
      )
      .bind(id, provider ? "claude-api" : agentId, provider ?? null, hostId, projectId, TS, TS)
      .run();
  };
  const deleteLease = async (id: string) => {
    await db.prepare("DELETE FROM leases WHERE id = ?").bind(id).run();
  };

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { async fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "candidates-characteristic-test" },
    });
    db = await mf.getD1Database("DB");
    await applyMigrations(db, (f) => f < "0043");
    await db.prepare("PRAGMA foreign_keys = 1").run();

    const macLabels = (anthropic: boolean) => [
      "os:macos",
      "tool:claude",
      "tool:unity",
      "tool:antigravity",
      "reach:ssh",
      ...(anthropic ? ["key:anthropic-api"] : []),
      "key:tokenharbor",
      "key:openrouter",
      "key:zai",
    ];
    const hosts: [string, string, string[], Record<string, unknown>, number][] = [
      [
        "mac-a",
        "relay",
        macLabels(true),
        { ssh_host: "mac-a", platform: "darwin", repo_root: "~/src" },
        10,
      ],
      [
        "mac-b",
        "relay",
        macLabels(false),
        { ssh_host: "mac-b", platform: "darwin", repo_root: "~/src" },
        20,
      ],
      ["cloud", "container", ["os:linux", "tool:claude"], { environment_id: "env_x" }, 30],
    ];
    // id, kind, pool, needs, abilities, max, config, sort。影の行の pool は muse / conductor が null (本番と同じ)
    const agents: [
      string,
      string,
      string | null,
      string[],
      string[],
      number | null,
      Record<string, unknown>,
      number,
    ][] = [
      [
        "conductor",
        "conductor",
        "claude-subscription",
        [],
        ["coding"],
        null,
        { relay_host: "mac-a" },
        5,
      ],
      [
        "muse",
        "muse",
        "muse-subscription",
        ["reach:ssh"],
        ["coding", "agent:muse"],
        null,
        { control_host: "mac-a" },
        10,
      ],
      [
        "claude",
        "claude",
        "claude-subscription",
        ["tool:claude"],
        ["coding", "send:midway"],
        null,
        {},
        20,
      ],
      [
        "claude-api",
        "claude-api",
        "claude-api",
        ["tool:claude", "os:macos", "key:anthropic-api"],
        ["coding", "see:image"],
        1,
        {
          api_key_file: "~/.config/claude-sdk-chat/config.json",
          cli_path: "~/.local/bin/claude",
          model: null,
        },
        30,
      ],
      [
        "claude-api-tokenharbor",
        "claude-api",
        null,
        ["tool:claude", "os:macos", "key:tokenharbor"],
        ["coding", "see:image"],
        1,
        {
          api_key_file: "~/.config/quartetto/keys/tokenharbor",
          cli_path: "~/.local/bin/claude",
          model: "th/model",
          base_url: "https://example.com/th",
          auth_env: "ANTHROPIC_AUTH_TOKEN",
        },
        31,
      ],
      [
        "antigravity",
        "antigravity",
        null,
        ["tool:antigravity"],
        ["coding"],
        null,
        { cli_path: "agy", model: null },
        32,
      ],
      [
        "claude-api-openrouter",
        "claude-api",
        null,
        ["tool:claude", "os:macos", "key:openrouter"],
        ["coding", "see:image"],
        1,
        {
          api_key_file: "~/.config/quartetto/keys/openrouter",
          cli_path: "~/.local/bin/claude",
          model: "or/model",
          base_url: "https://example.com/or",
          auth_env: "ANTHROPIC_AUTH_TOKEN",
        },
        33,
      ],
      [
        "claude-api-zai",
        "claude-api",
        null,
        ["tool:claude", "os:macos", "key:zai"],
        ["coding", "see:image"],
        1,
        {
          api_key_file: "~/.config/quartetto/keys/zai",
          cli_path: "~/.local/bin/claude",
          model: "zai/model",
          base_url: "https://example.com/zai",
          auth_env: "ANTHROPIC_AUTH_TOKEN",
        },
        34,
      ],
    ];
    const rows: string[] = [
      `INSERT INTO projects (id, name, repo, config, created_at, updated_at) VALUES ('game', 'Game', NULL, '{"default_requires":[]}', '${TS}', '${TS}')`,
      `INSERT INTO projects (id, name, repo, config, created_at, updated_at) VALUES ('other', 'Other', NULL, '{"default_requires":[]}', '${TS}', '${TS}')`,
      ...["claude-subscription", "muse-subscription", "claude-api"].map(
        (id) =>
          `INSERT INTO pools (id, capacity, paused_until, created_at, updated_at) VALUES ('${id}', NULL, NULL, '${TS}', '${TS}')`,
      ),
      ...hosts.map(
        ([id, start, labels, config, sort]) =>
          `INSERT INTO hosts (id, name, start, labels, max_concurrency, one_lease_per_project, access_policy, config, enabled, sort_order, created_at, updated_at)
           VALUES ('${id}', '${id}', '${start}', ${json(labels)}, NULL, 0, NULL, ${json(config)}, 1, ${sort}, '${TS}', '${TS}')`,
      ),
      ...agents.map(
        ([id, kind, pool, needs, abilities, max, config, sort]) =>
          `INSERT INTO agents (id, kind, name, pool_id, needs, abilities, max_concurrency, config, enabled, sort_order, created_at, updated_at)
           VALUES ('${id}', '${kind}', '${id}', ${q(pool)}, ${json(needs)}, ${json(abilities)}, ${max ?? "NULL"}, ${json(config)}, 1, ${sort}, '${TS}', '${TS}')`,
      ),
      ...agents.map(([id, kind, pool, , abilities, max, , sort]) => {
        const shadowPool = id === "muse" || id === "conductor" ? null : pool;
        const hostId = id === "conductor" ? "'mac-a'" : "NULL";
        return `INSERT INTO executors (id, kind, name, pool_id, capabilities, max_concurrency, config, enabled, sort_order, agent_id, host_id, created_at, updated_at)
           VALUES ('${id}', '${kind}', '${id}', ${q(shadowPool)}, ${json(abilities)}, ${max ?? "NULL"}, '{"one_lease_per_project":false}', 1, ${sort}, '${id}', ${hostId}, '${TS}', '${TS}')`;
      }),
      // 終わった提供元の lease。影の行を消す migration が参照で落ちないことも兼ねる
      `INSERT INTO leases (id, executor_id, agent_id, host_id, project_id, status, acquired_at, updated_at, released_at)
       VALUES ('lse_00000000000000aa', 'claude-api-zai', 'claude-api-zai', 'mac-b', 'game', 'released', '${TS}', '${TS}', '${TS}')`,
    ];
    for (const sql of rows) await db.prepare(sql).run();
    const migrationFiles = await readdir(
      join(dirname(fileURLToPath(import.meta.url)), "../migrations"),
    );
    if (migrationFiles.some((f) => f >= "0043")) {
      await applyMigrations(db, (f) => f >= "0043");
    }
    const providers = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'providers'")
      .first();
    hasProviders = providers !== null;
    legacyProviderAgents =
      (await db.prepare("SELECT id FROM agents WHERE id = 'claude-api-tokenharbor'").first()) !==
      null;
    env = { DB: db, HUB_TOKEN: TOKEN } as Env;
  });

  it("移行時のプライマリを保存し、有効な Worker 1件だけに変更できる", async () => {
    const select = (id: string) =>
      settingsActions(db).updateAgentSettings(id, { is_primary: true });
    const selected = async () =>
      (await req("/v1/agents")).body.items.filter((a: Body) => a.is_primary).map((a: Body) => a.id);
    expect(await db.prepare("SELECT agent_id FROM primary_agent").first("agent_id")).toBe("muse");
    expect(await selected()).toEqual(["muse"]);
    try {
      await db.prepare("DELETE FROM primary_agent").run();
      expect(await selected()).toEqual([]);
      expect((await candidates()).some((c) => c.is_primary)).toBe(false);
      expect(await select("antigravity")).toEqual({ ok: true });
      expect(await select("conductor")).toEqual({ ok: false });
      expect(await select("missing")).toEqual({ ok: false });
      await db.prepare("UPDATE agents SET enabled=0 WHERE id='muse'").run();
      expect(await select("muse")).toEqual({ ok: false });
      expect(await selected()).toEqual(["antigravity"]);
    } finally {
      await db.prepare("UPDATE agents SET enabled=1 WHERE id='muse'").run();
      await select("muse");
    }
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it("候補の並びはエージェントの優先、次に台の優先。鍵の無い台には提供元が組めない", async () => {
    const list = await candidates();
    expect(seq(list)).toEqual([
      "muse@-",
      "muse@mac-a",
      "muse@mac-b",
      "conductor@mac-a",
      "claude@mac-a",
      "claude@mac-b",
      "claude@cloud",
      "claude-api@mac-a",
      "claude-api-tokenharbor@mac-a",
      "claude-api-tokenharbor@mac-b",
      "claude-api-openrouter@mac-a",
      "claude-api-openrouter@mac-b",
      "claude-api-zai@mac-a",
      "claude-api-zai@mac-b",
      "antigravity@mac-a",
      "antigravity@mac-b",
    ]);
    expect(list.every((c) => c.available && c.reason === null)).toBe(true);
  });

  it("Conductor は relay_host の台にだけ、Muse は台なしでも組める", async () => {
    const list = await candidates();
    expect(list.filter((c) => c.agent_id === "conductor").map((c) => c.host_id)).toEqual(["mac-a"]);
    expect(find(list, "muse", null)?.available).toBe(true);
  });

  it("requires はエージェントができることと台が出すものの両方に照らす", async () => {
    expect(seq(await candidates("see:image"))).toEqual([
      "claude-api@mac-a",
      "claude-api-tokenharbor@mac-a",
      "claude-api-tokenharbor@mac-b",
      "claude-api-openrouter@mac-a",
      "claude-api-openrouter@mac-b",
      "claude-api-zai@mac-a",
      "claude-api-zai@mac-b",
    ]);
    const unity = seq(await candidates("tool:unity"));
    expect(unity).not.toContain("muse@-");
    expect(unity).not.toContain("claude@cloud");
    expect(unity).toContain("conductor@mac-a");
  });

  it("使わないエージェントは理由付きで出て、使わない台は出ない", async () => {
    await db.prepare("UPDATE agents SET enabled = 0 WHERE id = 'claude'").run();
    await db.prepare("UPDATE hosts SET enabled = 0 WHERE id = 'mac-b'").run();
    try {
      const list = await candidates();
      expect(list.some((c) => c.host_id === "mac-b")).toBe(false);
      const claude = list.filter((c) => c.agent_id === "claude");
      expect(claude.length).toBeGreaterThan(0);
      expect(claude.every((c) => !c.available && c.reason === "agent_disabled")).toBe(true);
      expect(find(list, "muse", "mac-a")?.available).toBe(true);
    } finally {
      await db.prepare("UPDATE agents SET enabled = 1 WHERE id = 'claude'").run();
      await db.prepare("UPDATE hosts SET enabled = 1 WHERE id = 'mac-b'").run();
    }
  });

  it("枠の停止はその枠の候補だけを止める", async () => {
    await db
      .prepare("UPDATE pools SET paused_until = '2999-01-01T00:00:00.000Z' WHERE id = 'claude-api'")
      .run();
    try {
      const list = await candidates();
      expect(find(list, "claude-api", "mac-a")?.reason).toBe("pool_paused");
      expect(find(list, "claude-api-tokenharbor", "mac-a")?.available).toBe(true);
    } finally {
      await db.prepare("UPDATE pools SET paused_until = NULL WHERE id = 'claude-api'").run();
    }
  });

  it("枠の上限は Anthropic の提供先だけに効き、無料の提供元は数えない", async () => {
    await db.prepare("UPDATE pools SET capacity = 1 WHERE id = 'claude-api'").run();
    await insertLease("lse_00000000000000b1", "claude-api", "mac-a", "other");
    try {
      const list = await candidates();
      expect(find(list, "claude-api", "mac-a")?.reason).toBe("capacity_exceeded");
      expect(find(list, "claude-api-tokenharbor", "mac-a")?.available).toBe(true);
      expect(find(list, "claude-api-openrouter", "mac-b")?.available).toBe(true);
    } finally {
      await deleteLease("lse_00000000000000b1");
      await db.prepare("UPDATE pools SET capacity = NULL WHERE id = 'claude-api'").run();
    }
  });

  it("提供元ごとの上限 1 は、その提供元だけに効く", async () => {
    await insertLease("lse_00000000000000b2", "claude-api-tokenharbor", "mac-a", "other");
    try {
      const list = await candidates();
      expect(find(list, "claude-api-tokenharbor", "mac-a")?.reason).toBe("capacity_exceeded");
      expect(find(list, "claude-api-tokenharbor", "mac-b")?.reason).toBe("capacity_exceeded");
      expect(find(list, "claude-api-openrouter", "mac-a")?.available).toBe(true);
      expect(find(list, "claude-api", "mac-a")?.available).toBe(true);
    } finally {
      await deleteLease("lse_00000000000000b2");
    }
  });

  it("台の同時数はエージェントをまたいで効き、Conductor は数えない", async () => {
    await db.prepare("UPDATE hosts SET max_concurrency = 1 WHERE id = 'mac-a'").run();
    await insertLease("lse_00000000000000b3", "muse", "mac-a", "other");
    try {
      const list = await candidates();
      expect(find(list, "conductor", "mac-a")?.available).toBe(true);
      expect(find(list, "muse", null)?.available).toBe(true);
      expect(find(list, "muse", "mac-a")?.reason).toBe("capacity_exceeded");
      expect(find(list, "claude", "mac-a")?.reason).toBe("capacity_exceeded");
      expect(find(list, "claude", "mac-b")?.available).toBe(true);
    } finally {
      await deleteLease("lse_00000000000000b3");
      await db.prepare("UPDATE hosts SET max_concurrency = NULL WHERE id = 'mac-a'").run();
    }
  });

  it("1 台で同じプロジェクトは同時に 1 つ", async () => {
    await db.prepare("UPDATE hosts SET one_lease_per_project = 1 WHERE id = 'mac-b'").run();
    await insertLease("lse_00000000000000b4", "claude", "mac-b", "game");
    try {
      const list = await candidates();
      expect(find(list, "claude", "mac-b")?.reason).toBe("project_busy");
      expect(find(list, "claude-api-tokenharbor", "mac-b")?.reason).toBe("project_busy");
      expect(find(list, "claude", "mac-a")?.available).toBe(true);
    } finally {
      await deleteLease("lse_00000000000000b4");
      await db.prepare("UPDATE hosts SET one_lease_per_project = 0 WHERE id = 'mac-b'").run();
    }
  });

  it("週間分と追加分が両方尽きたときだけ Muse を外し、リセット後は戻す", async () => {
    const plan = async (weekly: number, extra: number, reset = "2999-01-01T00:00:00Z") => {
      const usage = {
        measured_at: new Date().toISOString(),
        windows: [
          { kind: "seven_day", percent_used: weekly, resets_at: reset },
          { kind: "extra_tokens", percent_used: extra, resets_at: null },
        ],
      };
      await db
        .prepare("UPDATE pools SET usage=? WHERE id='muse-subscription'")
        .bind(JSON.stringify(usage))
        .run();
      return (await req("/v1/candidates?project_id=game&requires=coding")).body
        .recommended_agent_id;
    };
    try {
      expect(await plan(100, 19)).toBe("muse");
      const start = await post("/v1/leases", {
        project_id: "game",
        requires: ["coding"],
        exclude_pool_id: "claude-subscription",
      });
      expect(start.status).toBe(201);
      expect(start.body.agent_id).toBe("muse");
      await post(`/v1/leases/${start.body.id}/release`, {});
      expect(await plan(100, 99)).toBe("muse");
      expect(await plan(80, 100)).toBe("muse");
      expect(await plan(100, 100)).toBe("claude");
      expect(await plan(100, 100, "2000-01-01T00:00:00Z")).toBe("muse");
    } finally {
      await db.prepare("UPDATE pools SET usage=NULL WHERE id='muse-subscription'").run();
    }
  });

  it("プライマリは満員なら待機し、明示指定と並列実行ではほかの候補を使う", async () => {
    const start = async (options: Body = {}) => {
      const res = await post("/v1/leases", {
        project_id: "game",
        requires: ["coding"],
        ...options,
      });
      if (res.status === 201) await post(`/v1/leases/${res.body.id}/release`, {});
      return res;
    };
    expect((await start()).body.agent_id).toBe("muse");
    await db.prepare("UPDATE agents SET max_concurrency=1 WHERE id='muse'").run();
    await insertLease("lse_00000000000000b9", "muse", "mac-a", "other");
    try {
      expect((await start()).body.error.code).toBe("primary_busy");
      expect((await req("/v1/candidates?project_id=game&requires=coding")).body.wait_for).toBe(
        "muse",
      );
      expect((await start({ agent_id: "antigravity" })).body.agent_id).toBe("antigravity");
      expect((await start({ parallel: true })).body.agent_id).toBe("claude");
      expect(
        (await start({ parallel: true, exclude_pool_id: "claude-subscription" })).body.agent_id,
      ).toBe("claude-api");
      await db
        .prepare("UPDATE pools SET usage=? WHERE id='muse-subscription'")
        .bind(
          JSON.stringify({
            windows: [{ kind: "seven_day", percent_used: 100, resets_at: "2999-01-01T00:00:00Z" }],
          }),
        )
        .run();
      expect((await start()).body.agent_id).toBe("claude");
    } finally {
      await deleteLease("lse_00000000000000b9");
      await db.prepare("UPDATE agents SET max_concurrency=NULL WHERE id='muse'").run();
      await db.prepare("UPDATE pools SET usage=NULL WHERE id='muse-subscription'").run();
    }
    expect((await start()).body.agent_id).toBe("muse");
    try {
      await settingsActions(db).updateAgentSettings("antigravity", { is_primary: true });
      expect((await start()).body.agent_id).toBe("antigravity");
      await db.prepare("UPDATE agents SET enabled=0 WHERE id='antigravity'").run();
      expect((await start()).body.agent_id).toBe("muse");
    } finally {
      await db.prepare("UPDATE agents SET enabled=1 WHERE id='antigravity'").run();
      await settingsActions(db).updateAgentSettings("muse", { is_primary: true });
    }
  });

  it("provider_id で提供元を指定して lease が取れる", async () => {
    const res = await post("/v1/leases", {
      project_id: "game",
      provider_id: "tokenharbor",
      requires: ["coding"],
    });
    expect(res.status).toBe(201);
    expect(res.body.host_id).toBe("mac-a");
    await post(`/v1/leases/${res.body.id}/release`, {});
  });

  it("指定を省くと候補の並び順に取る", async () => {
    const res = await post("/v1/leases", { project_id: "game", requires: ["see:image"] });
    expect(res.status).toBe(201);
    expect(res.body.host_id).toBe("mac-a");
    await post(`/v1/leases/${res.body.id}/release`, {});
  });
});
