import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { projectBody } from "./fixtures.js";
import { applyMigrations } from "./read-cost.js";

// エージェントと台 (docs/design/agents-hosts.md)
const TOKEN = "test-token";
const TS = "2026-12-01T00:00:00.000Z";
const app = createApp();

// biome-ignore lint/suspicious/noExplicitAny: 応答の形をテストごとに読むため
type Body = any;

function client(env: () => Env) {
  const req = async (
    path: string,
    init: RequestInit = {},
  ): Promise<{ status: number; body: Body }> => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${TOKEN}`);
    if (init.body) headers.set("Content-Type", "application/json");
    const res = await app.request(path, { ...init, headers }, env());
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  return {
    req,
    post: (path: string, body: unknown) =>
      req(path, { method: "POST", body: JSON.stringify(body) }),
    put: (path: string, body: unknown) => req(path, { method: "PUT", body: JSON.stringify(body) }),
  };
}

describe("migration 0034 (エージェントの行をエージェントと台に分ける)", () => {
  let mf: Miniflare;
  let db: D1Database;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { async fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "quartetto-migration-0034-test" },
    });
    db = await mf.getD1Database("DB");
    await applyMigrations(db, (f) => f < "0034");
    await db.prepare("PRAGMA foreign_keys = 1").run();
    const local = (id: string, caps: string[], max: number, extra = "") =>
      `INSERT INTO executors (id, kind, name, pool_id, capabilities, max_concurrency, config, enabled, sort_order, created_at, updated_at) VALUES ('${id}', 'claude-local', '${id}', 'sub', '${JSON.stringify(caps)}', ${max}, '{"ssh_host":"${id}","ssh_user":"u","platform":"darwin","repo_root":"~/src","one_lease_per_project":true${extra}}', 1, 30, '${TS}', '${TS}')`;
    const rows = [
      `INSERT INTO projects (id, name, repo, config, created_at, updated_at) VALUES ('game', 'Game', 'o/game', '{}', '${TS}', '${TS}')`,
      `INSERT INTO pools (id, capacity, created_at, updated_at) VALUES ('sub', NULL, '${TS}', '${TS}')`,
      `INSERT INTO pools (id, capacity, created_at, updated_at) VALUES ('api', NULL, '${TS}', '${TS}')`,
      `INSERT INTO pools (id, capacity, created_at, updated_at) VALUES ('muse-subscription', NULL, '${TS}', '${TS}')`,
      local("mac-a", ["coding", "os:macos", "unity"], 4, ',"bridge_environment_ids":["x"]'),
      local("mac-b", ["coding", "os:macos", "unity", "xcode", "unreal"], 2),
      `INSERT INTO executors (id, kind, name, pool_id, capabilities, max_concurrency, config, enabled, sort_order, created_at, updated_at) VALUES ('cloud', 'claude-cloud', 'Cloud', 'sub', '["coding","os:linux"]', NULL, '{"environment_id":"env_x","one_lease_per_project":false}', 1, 50, '${TS}', '${TS}')`,
      `INSERT INTO executors (id, kind, name, pool_id, capabilities, max_concurrency, config, enabled, sort_order, created_at, updated_at) VALUES ('mac-b-api', 'claude-api', 'API', 'api', '["coding","os:macos"]', 1, '{"ssh_host":"mac-b","api_key_file":"/k.json","cli_path":"/bin/claude","model":null,"platform":"darwin","repo_root":"~/src","one_lease_per_project":false}', 1, 70, '${TS}', '${TS}')`,
      `INSERT INTO executors (id, kind, name, pool_id, capabilities, max_concurrency, config, enabled, sort_order, created_at, updated_at) VALUES ('muse', 'muse', 'Muse', NULL, '["coding","agent:muse","unity"]', NULL, '{"ssh_host":"mac-a","repo_root":"~/src","mac_access":"Unity と Xcode を使ってよい","one_lease_per_project":false}', 1, 10, '${TS}', '${TS}')`,
      `INSERT INTO executors (id, kind, name, pool_id, capabilities, max_concurrency, config, enabled, sort_order, created_at, updated_at) VALUES ('conductor', 'conductor', 'Conductor', NULL, '["coding"]', NULL, '{"relay_host":"mac-a","one_lease_per_project":false}', 1, 60, '${TS}', '${TS}')`,
      `INSERT INTO tasks (id, project_id, title, data, created_at, updated_at) VALUES ('tsk_0000000000000001', 'game', 't', '{"host":"mac-b"}', '${TS}', '${TS}')`,
      `INSERT INTO leases (id, executor_id, project_id, task_id, acquired_at, updated_at) VALUES ('lse_0000000000000001', 'mac-b-api', 'game', NULL, '${TS}', '${TS}')`,
      `INSERT INTO leases (id, executor_id, project_id, task_id, acquired_at, updated_at) VALUES ('lse_0000000000000002', 'muse', 'game', 'tsk_0000000000000001', '${TS}', '${TS}')`,
      `INSERT INTO leases (id, executor_id, project_id, task_id, acquired_at, updated_at) VALUES ('lse_0000000000000003', 'muse', 'game', NULL, '${TS}', '${TS}')`,
      `INSERT INTO leases (id, executor_id, project_id, task_id, acquired_at, updated_at) VALUES ('lse_0000000000000004', 'conductor', 'game', NULL, '${TS}', '${TS}')`,
      `INSERT INTO leases (id, executor_id, project_id, task_id, acquired_at, updated_at) VALUES ('lse_0000000000000005', 'cloud', 'game', NULL, '${TS}', '${TS}')`,
    ];
    for (const sql of rows) await db.prepare(sql).run();
    await applyMigrations(db, (f) => f.startsWith("0034"));
  });

  afterAll(async () => {
    await mf.dispose();
  });

  const row = async (table: string, id: string) =>
    db.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first<Record<string, unknown>>();

  it("claude-local の行を中継で入る台にし、ラベルを OS・入っている物・claude・中継の ssh に分ける", async () => {
    const host = await row("hosts", "mac-b");
    expect(host?.start).toBe("relay");
    expect(JSON.parse(host?.labels as string).sort()).toEqual(
      ["os:macos", "reach:ssh", "tool:claude", "tool:unity", "tool:unreal", "tool:xcode"].sort(),
    );
    expect(host?.max_concurrency).toBe(2);
    expect(host?.one_lease_per_project).toBe(1);
    expect(host?.access_policy).toBe("Unity と Xcode を使ってよい");
    const config = JSON.parse((await row("hosts", "mac-a"))?.config as string);
    expect(config).toEqual({
      ssh_host: "mac-a",
      ssh_user: "u",
      platform: "darwin",
      repo_root: "~/src",
    });
  });

  it("claude-cloud の行は入れ物を作る台にする", async () => {
    const host = await row("hosts", "cloud");
    expect(host?.start).toBe("container");
    expect(JSON.parse(host?.labels as string).sort()).toEqual(["os:linux", "tool:claude"]);
    expect(JSON.parse(host?.config as string)).toEqual({ environment_id: "env_x" });
  });

  it("エージェントを 4 つ作り、Conductor は Claude の枠、Muse は Muse の枠に付ける", async () => {
    const { results } = await db
      .prepare("SELECT id, kind, pool_id, needs, config FROM agents ORDER BY id")
      .all<{
        id: string;
        kind: string;
        pool_id: string | null;
        needs: string;
        config: string;
      }>();
    expect(results.map((r) => [r.id, r.pool_id])).toEqual([
      ["claude", "sub"],
      ["claude-api", "api"],
      ["conductor", "sub"],
      ["muse", "muse-subscription"],
    ]);
    const muse = results.find((r) => r.id === "muse");
    expect(JSON.parse(muse?.needs as string)).toEqual(["reach:ssh"]);
    expect(JSON.parse(muse?.config as string)).toEqual({ control_host: "mac-a" });
    const api = results.find((r) => r.id === "claude-api");
    expect(JSON.parse(api?.config as string)).toEqual({
      api_key_file: "/k.json",
      cli_path: "/bin/claude",
      model: null,
    });
  });

  it("いまの lease を、エージェントと台に読み替える (Muse はタスクの台から)", async () => {
    const { results } = await db
      .prepare("SELECT id, agent_id, host_id FROM leases ORDER BY id")
      .all<{ id: string; agent_id: string | null; host_id: string | null }>();
    expect(results.map((r) => [r.agent_id, r.host_id])).toEqual([
      ["claude-api", "mac-b"],
      ["muse", "mac-b"],
      ["muse", null],
      ["conductor", "mac-a"],
      ["claude", "cloud"],
    ]);
  });
});

describe("エージェントと台の登録と lease", () => {
  let mf: Miniflare;
  let env: Env;
  const { req, post, put } = client(() => env);

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { async fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "agents-hosts-test" },
    });
    const db = await mf.getD1Database("DB");
    await applyMigrations(db);
    env = {
      DB: db,
      HUB_TOKEN: TOKEN,
      RELAY_AGENT_TOKENS: JSON.stringify({ box: "box-token" }),
    } as Env;
    expect((await put("/v1/projects/game", projectBody("Game", null))).status).toBe(200);
    expect(
      (
        await put("/v1/agents/muse", {
          kind: "muse",
          name: "Muse",
          pool_id: null,
          needs: ["reach:ssh"],
          abilities: ["coding", "agent:muse"],
          max_concurrency: null,
          config: { control_host: "mac-a" },
          enabled: true,
          sort_order: 10,
        })
      ).status,
    ).toBe(200);
    const relay = { ssh_host: "mac-a", platform: "darwin", repo_root: "~/src" };
    for (const id of ["mac-a", "box"]) {
      const res = await put(`/v1/hosts/${id}`, {
        name: id,
        start: "relay",
        max_concurrency: 2,
        one_lease_per_project: true,
        access_policy: null,
        config: relay,
        enabled: true,
        sort_order: 10,
      });
      expect(res.status).toBe(200);
    }
    // 台のラベルは台の報告が書く。ここではテストのために直接書く
    await db
      .prepare("UPDATE hosts SET labels = ? WHERE id = 'mac-a'")
      .bind(JSON.stringify(["os:macos", "tool:claude", "reach:ssh"]))
      .run();
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it("台の config の欠けとエージェントの config の欠けを鍵の名前で断る", async () => {
    const host = await put("/v1/hosts/bad", {
      name: "bad",
      start: "relay",
      max_concurrency: null,
      one_lease_per_project: false,
      access_policy: null,
      config: { ssh_host: "x" },
      enabled: true,
      sort_order: 1,
    });
    expect(host.status).toBe(400);
    expect(host.body.error.details.missing).toEqual(["platform", "repo_root"]);
    const agent = await put("/v1/agents/bad", {
      kind: "claude-api",
      name: "bad",
      pool_id: null,
      needs: [],
      abilities: [],
      max_concurrency: null,
      config: { api_key_file: "/k.json" },
      enabled: true,
      sort_order: 1,
    });
    expect(agent.status).toBe(400);
    expect(agent.body.error.details.missing).toEqual(["cli_path"]);
  });

  it("base_url があって model の無い提供先の行は断り、model があれば通す", async () => {
    const body = (extra: Record<string, unknown>) => ({
      name: "provider-a",
      pool_id: null,
      base_url: "https://api.example.com/anthropic",
      auth_env: "ANTHROPIC_AUTH_TOKEN",
      api_key_file: "~/.config/quartetto/keys/provider-a",
      model: null,
      max_concurrency: 1,
      enabled: true,
      sort_order: 80,
      ...extra,
    });
    const noModel = await put("/v1/providers/provider-a", body({}));
    expect(noModel.status).toBe(400);
    expect(noModel.body.error.code).toBe("validation_failed");
    expect(noModel.body.error.details.missing).toEqual(["model"]);
    const ok = await put("/v1/providers/provider-a", body({ model: "provider/model-x" }));
    expect(ok.status).toBe(200);
    expect(ok.body.model).toBe("provider/model-x");
    // auth_env の値が決まった 2 つでなければ断る
    const badAuth = await put(
      "/v1/providers/provider-a",
      body({ model: "provider/model-x", auth_env: "SOME_KEY" }),
    );
    expect(badAuth.status).toBe(400);
  });

  it("台を置き換えても、台の報告が書いたラベルは残す", async () => {
    const res = await put("/v1/hosts/mac-a", {
      name: "mac-a",
      start: "relay",
      max_concurrency: 3,
      one_lease_per_project: true,
      access_policy: "Unity を使ってよい",
      config: { ssh_host: "mac-a", platform: "darwin", repo_root: "~/src" },
      enabled: true,
      sort_order: 10,
    });
    expect(res.status).toBe(200);
    expect(res.body.labels).toEqual(["os:macos", "tool:claude", "reach:ssh"]);
    expect(res.body.max_concurrency).toBe(3);
  });

  it("Muse の lease に台を渡すと、エージェントと台を lease に残し、台ごとの作業中の数に入れる", async () => {
    const res = await post("/v1/leases", {
      project_id: "game",
      agent_id: "muse",
      host_id: "mac-a",
      requires: [],
    });
    expect(res.status).toBe(201);
    expect([res.body.agent_id, res.body.host_id]).toEqual(["muse", "mac-a"]);
    const hosts = await req("/v1/hosts");
    const counts = Object.fromEntries(
      hosts.body.items.map((h: { id: string; active: number }) => [h.id, h.active]),
    );
    expect(counts).toEqual({ "mac-a": 1, box: 0 });
    const agent = await req("/v1/agents/muse");
    expect(agent.body.active).toBe(1);
  });

  it("エージェントが台に要るものを台が出さなければ断る", async () => {
    const res = await post("/v1/leases", {
      project_id: "game",
      agent_id: "muse",
      host_id: "box",
      requires: [],
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("requirements_unmet");
  });

  it("台の報告は、その台の中継の鍵でだけ受け、ラベルと置き場所を書く", async () => {
    const report = {
      labels: ["os:linux", "tool:claude", "reach:ssh"],
      tools: { claude: ["/bin/claude"] },
      notes: { unity: "Unity の Editor が見つかりません" },
    };
    const send = (host: string, token: string) =>
      app.request(
        `/v1/relay/${host}/report`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify(report),
        },
        env,
      );
    expect((await send("box", "wrong")).status).toBe(401);
    expect((await send("box", "box-token")).status).toBe(200);
    const host = await req("/v1/hosts/box");
    expect(host.body.labels).toEqual(report.labels);
    expect(host.body.tools).toEqual(report.tools);
    expect(host.body.tool_notes).toEqual(report.notes);
    expect(host.body.labels_reported_at).not.toBeNull();
    const fits = await post("/v1/leases", {
      project_id: "game",
      agent_id: "muse",
      host_id: "box",
      requires: [],
    });
    expect(fits.status).toBe(201);
    expect(fits.body.host_id).toBe("box");
  });

  it("旧Claudeクラウドは候補と明示指定から外し、ローカルの台は使える", async () => {
    expect(
      await put("/v1/agents/test-legacy-claude", {
        kind: "claude",
        name: "Claude",
        pool_id: null,
        needs: ["tool:claude"],
        abilities: ["test:legacy-claude"],
        max_concurrency: null,
        config: {},
        enabled: true,
        sort_order: 1000,
      }),
    ).toMatchObject({ status: 200 });
    expect(
      await put("/v1/hosts/test-legacy-container", {
        name: "Old container",
        start: "container",
        max_concurrency: null,
        one_lease_per_project: false,
        access_policy: null,
        config: { environment_id: "env_test" },
        enabled: true,
        sort_order: 1000,
      }),
    ).toMatchObject({ status: 200 });
    try {
      await env.DB.prepare("UPDATE hosts SET labels = ? WHERE id = ?")
        .bind(JSON.stringify(["tool:claude"]), "test-legacy-container")
        .run();
      const sel = await req("/v1/candidates?project_id=game&requires=test:legacy-claude");
      expect(sel.status).toBe(200);
      expect(sel.body.candidates.map((c: Body) => c.host_id)).toContain("mac-a");
      expect(sel.body.candidates.map((c: Body) => c.host_id)).not.toContain(
        "test-legacy-container",
      );
      const acq = await post("/v1/leases", {
        project_id: "game",
        agent_id: "test-legacy-claude",
        host_id: "test-legacy-container",
        requires: [],
      });
      expect(acq).toMatchObject({ status: 409, body: { error: { code: "requirements_unmet" } } });
    } finally {
      await env.DB.prepare("DELETE FROM hosts WHERE id = 'test-legacy-container'").run();
      await env.DB.prepare("DELETE FROM agents WHERE id = 'test-legacy-claude'").run();
    }
  });

  it("host_id だけを渡したら断る", async () => {
    const res = await post("/v1/leases", { project_id: "game", host_id: "mac-a", requires: [] });
    expect(res.status).toBe(400);
  });

  it("候補は、台の決まらない Muse を、台なしと要るものを出す台ごとに開き、できることと台のラベルで照らす", async () => {
    expect((await put("/v1/projects/lab", projectBody("Lab", null))).status).toBe(200);
    await env.DB.prepare("UPDATE hosts SET labels = ? WHERE id = 'mac-a'")
      .bind(JSON.stringify(["os:macos", "tool:claude", "tool:unity", "reach:ssh"]))
      .run();
    const muse = await req("/v1/candidates?project_id=lab&requires=agent:muse");
    expect(muse.body.candidates[0].operations).toEqual({
      adapter: "muse",
      send: "midway",
      interrupt: true,
      reuse: false,
      approval: true,
      publish: false,
      model_source: "none",
    });
    expect(muse.body.candidates.map((c: Body) => c.host_id)).toEqual([null, "box", "mac-a"]);
    const unity = await req("/v1/candidates?project_id=lab&requires=tool:unity,agent:muse");
    expect(unity.body.candidates.map((c: Body) => [c.agent_id, c.host_id])).toEqual([
      ["muse", "mac-a"],
    ]);
    expect(unity.body.candidates[0].capabilities).toEqual([
      "coding",
      "agent:muse",
      "os:macos",
      "tool:claude",
      "tool:unity",
      "reach:ssh",
      "send:midway",
    ]);
  });

  it("台の決まらないエージェントの lease は、渡された台のラベルで requires を照らす", async () => {
    const lease = (host: string | null) =>
      post("/v1/leases", {
        project_id: "lab",
        agent_id: "muse",
        ...(host ? { host_id: host } : {}),
        requires: ["tool:unity"],
      });
    const noHost = await lease(null);
    expect([noHost.status, noHost.body.error.code]).toEqual([409, "requirements_unmet"]);
    const box = await lease("box");
    expect([box.status, box.body.error.code]).toEqual([409, "requirements_unmet"]);
    const mac = await lease("mac-a");
    expect([mac.status, mac.body.host_id]).toEqual([201, "mac-a"]);
  });

  it("agent_id を省くと、要るものを出す台の Worker を選んで台を lease に残す", async () => {
    expect((await put("/v1/projects/lab2", projectBody("Lab2", null))).status).toBe(200);
    const res = await post("/v1/leases", { project_id: "lab2", requires: ["os:linux"] });
    expect([res.status, res.body.agent_id, res.body.host_id]).toEqual([201, "muse", "box"]);
  });

  it("候補に互換 API のモデルと操作だけを載せ、接続設定を返さない", async () => {
    const agent = await put("/v1/agents/provider-sample", {
      kind: "claude-api",
      name: "sample",
      pool_id: null,
      needs: ["tool:claude"],
      abilities: ["sample:api"],
      max_concurrency: null,
      enabled: true,
      sort_order: 10,
      config: { cli_path: "~/bin/claude" },
    });
    expect(agent.status).toBe(200);
    const provider = await put("/v1/providers/sample", {
      name: "sample",
      pool_id: null,
      base_url: "https://api.example.com/anthropic",
      auth_env: "ANTHROPIC_AUTH_TOKEN",
      api_key_file: "sample",
      model: "provider/model-x:free",
      max_concurrency: null,
      enabled: true,
      sort_order: 10,
    });
    expect(provider.status).toBe(200);
    await env.DB.prepare("UPDATE hosts SET labels = ? WHERE id = 'mac-a'")
      .bind(JSON.stringify(["os:macos", "tool:claude", "tool:unity", "reach:ssh", "key:sample"]))
      .run();
    const res = await req("/v1/candidates?project_id=game&requires=sample:api,send:midway");
    expect(res.body.candidates[0].provider_id).toBe("sample");
    expect(res.body.candidates[0].operations).toEqual({
      adapter: "claude-api",
      send: "midway",
      reuse: true,
      interrupt: false,
      approval: false,
      publish: false,
      model_source: "config",
      model: "provider/model-x:free",
    });
    expect(JSON.stringify(res.body)).not.toMatch(/api\.example|bin\/claude/);
  });

  it("台の要るエージェントの行は組める台ごとにだけ開き、台を渡されなければ組める台を選ぶ", async () => {
    const agent = await put("/v1/agents/claude", {
      kind: "claude",
      name: "Claude",
      pool_id: null,
      needs: ["tool:claude"],
      abilities: ["coding", "see:image"],
      max_concurrency: null,
      config: {},
      enabled: true,
      sort_order: 20,
    });
    expect(agent.status).toBe(200);
    expect((await put("/v1/projects/lab3", projectBody("Lab3", null))).status).toBe(200);
    // 台なしの候補は出さない (Muse と違い、Claude は台の上でしか動かない)
    const cands = await req("/v1/candidates?project_id=lab3&requires=see:image");
    expect(cands.body.candidates.map((c: Body) => `${c.agent_id}@${c.host_id}`).sort()).toEqual([
      "claude@box",
      "claude@mac-a",
    ]);
    const res = await post("/v1/leases", {
      project_id: "lab3",
      agent_id: "claude",
      requires: ["tool:unity"],
    });
    expect([res.status, res.body.agent_id, res.body.host_id]).toEqual([201, "claude", "mac-a"]);
    const xcode = await post("/v1/leases", {
      project_id: "lab3",
      agent_id: "claude",
      requires: ["tool:xcode"],
    });
    expect([xcode.status, xcode.body.error.code]).toEqual([409, "requirements_unmet"]);
  });

  it("候補はエージェントの優先の順 → 台の優先の順に並ぶ", async () => {
    // 台: box を mac-a より先にする (いまはどちらも 10 で id の順)
    await env.DB.prepare("UPDATE hosts SET sort_order = 5 WHERE id = 'box'").run();
    await env.DB.prepare("UPDATE hosts SET sort_order = 15 WHERE id = 'mac-a'").run();
    // エージェント: ord-b (20) を ord-a (30) より先にする
    for (const [id, sort] of [
      ["ord-a", 30],
      ["ord-b", 20],
    ] as const) {
      const agent = await put(`/v1/agents/${id}`, {
        kind: "claude",
        name: id,
        pool_id: null,
        needs: ["tool:claude"],
        abilities: ["coding", "ordtest"],
        max_concurrency: null,
        config: {},
        enabled: true,
        sort_order: sort,
      });
      expect(agent.status).toBe(200);
    }
    expect((await put("/v1/projects/lab4", projectBody("Lab4", null))).status).toBe(200);
    const res = await req("/v1/candidates?project_id=lab4&requires=ordtest");
    expect(res.body.candidates.map((c: Body) => `${c.agent_id}@${c.host_id}`)).toEqual([
      "ord-b@box",
      "ord-b@mac-a",
      "ord-a@box",
      "ord-a@mac-a",
    ]);
    expect(res.body.candidates.map((c: Body) => [c.agent_sort_order, c.host_sort_order])).toEqual([
      [20, 5],
      [20, 15],
      [30, 5],
      [30, 15],
    ]);
    // 台の順を入れ替えると、同じエージェントの中の並びが変わる
    await env.DB.prepare("UPDATE hosts SET sort_order = 25 WHERE id = 'box'").run();
    const res2 = await req("/v1/candidates?project_id=lab4&requires=ordtest");
    expect(res2.body.candidates.map((c: Body) => `${c.agent_id}@${c.host_id}`)).toEqual([
      "ord-b@mac-a",
      "ord-b@box",
      "ord-a@mac-a",
      "ord-a@box",
    ]);
  });

  it("PATCH は sort_order だけを変え、不正な値と無い行を断る", async () => {
    const patch = (path: string, body: unknown) =>
      req(path, { method: "PATCH", body: JSON.stringify(body) });
    const agent = await patch("/v1/agents/ord-a", { sort_order: 7 });
    expect([agent.status, agent.body.sort_order, agent.body.name]).toEqual([200, 7, "ord-a"]);
    const host = await patch("/v1/hosts/box", { sort_order: 3 });
    expect([host.status, host.body.sort_order, host.body.name]).toEqual([200, 3, "box"]);
    expect((await patch("/v1/agents/ord-a", { sort_order: 1.5 })).status).toBe(400);
    expect((await patch("/v1/hosts/box", {})).status).toBe(400);
    expect((await patch("/v1/agents/none", { sort_order: 1 })).status).toBe(404);
    expect((await patch("/v1/hosts/none", { sort_order: 1 })).status).toBe(404);
  });
});

describe("migration 0037 (Claude と Claude API の組の行をエージェントの行にまとめる)", () => {
  let mf: Miniflare;
  let db: D1Database;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { async fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "quartetto-migration-0037-test" },
    });
    db = await mf.getD1Database("DB");
    await applyMigrations(db, (f) => f < "0034");
    await db.prepare("PRAGMA foreign_keys = 1").run();
    const rows = [
      `INSERT INTO projects (id, name, repo, config, created_at, updated_at) VALUES ('game', 'Game', 'o/game', '{}', '${TS}', '${TS}')`,
      `INSERT INTO pools (id, capacity, created_at, updated_at) VALUES ('sub', NULL, '${TS}', '${TS}')`,
      `INSERT INTO pools (id, capacity, created_at, updated_at) VALUES ('api', NULL, '${TS}', '${TS}')`,
      `INSERT INTO pools (id, capacity, created_at, updated_at) VALUES ('muse-subscription', NULL, '${TS}', '${TS}')`,
      `INSERT INTO executors (id, kind, name, pool_id, capabilities, max_concurrency, config, enabled, sort_order, created_at, updated_at) VALUES ('mac-a', 'claude-local', 'mac-a', 'sub', '["coding","os:macos"]', 2, '{"ssh_host":"mac-a","ssh_user":"u","platform":"darwin","repo_root":"~/src","one_lease_per_project":true}', 1, 30, '${TS}', '${TS}')`,
      `INSERT INTO executors (id, kind, name, pool_id, capabilities, max_concurrency, config, enabled, sort_order, created_at, updated_at) VALUES ('cloud', 'claude-cloud', 'Cloud', 'sub', '["coding","os:linux"]', NULL, '{"environment_id":"env_x","one_lease_per_project":false}', 1, 50, '${TS}', '${TS}')`,
      `INSERT INTO executors (id, kind, name, pool_id, capabilities, max_concurrency, config, enabled, sort_order, created_at, updated_at) VALUES ('mac-a-api', 'claude-api', 'API', 'api', '["coding","os:macos"]', 1, '{"ssh_host":"mac-a","api_key_file":"/k.json","cli_path":"/bin/claude","model":null,"platform":"darwin","repo_root":"~/src","one_lease_per_project":false}', 1, 70, '${TS}', '${TS}')`,
      `INSERT INTO executors (id, kind, name, pool_id, capabilities, max_concurrency, config, enabled, sort_order, created_at, updated_at) VALUES ('muse', 'muse', 'Muse', NULL, '["coding","agent:muse"]', NULL, '{"ssh_host":"mac-a","repo_root":"~/src","mac_access":null,"one_lease_per_project":false}', 1, 10, '${TS}', '${TS}')`,
      `INSERT INTO leases (id, executor_id, project_id, task_id, acquired_at, updated_at) VALUES ('lse_0000000000000001', 'mac-a-api', 'game', NULL, '${TS}', '${TS}')`,
      `INSERT INTO leases (id, executor_id, project_id, task_id, acquired_at, updated_at) VALUES ('lse_0000000000000002', 'mac-a', 'game', NULL, '${TS}', '${TS}')`,
      `INSERT INTO leases (id, executor_id, project_id, task_id, acquired_at, updated_at) VALUES ('lse_0000000000000003', 'cloud', 'game', NULL, '${TS}', '${TS}')`,
      `INSERT INTO leases (id, executor_id, project_id, task_id, acquired_at, updated_at) VALUES ('lse_0000000000000004', 'muse', 'game', NULL, '${TS}', '${TS}')`,
    ];
    for (const sql of rows) await db.prepare(sql).run();
    await applyMigrations(db, (f) => f >= "0034" && f < "0038");
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it("組の行を消してエージェントごとの行にし、古い lease をその行へ読み替える", async () => {
    const { results: executors } = await db
      .prepare("SELECT id, agent_id, host_id, pool_id FROM executors ORDER BY id")
      .all();
    expect(executors).toEqual([
      { id: "claude", agent_id: "claude", host_id: null, pool_id: "sub" },
      { id: "claude-api", agent_id: "claude-api", host_id: null, pool_id: "api" },
      { id: "muse", agent_id: "muse", host_id: null, pool_id: null },
    ]);
    const { results: leases } = await db
      .prepare("SELECT id, executor_id, agent_id, host_id FROM leases ORDER BY id")
      .all();
    expect(leases).toEqual([
      {
        id: "lse_0000000000000001",
        executor_id: "claude-api",
        agent_id: "claude-api",
        host_id: "mac-a",
      },
      { id: "lse_0000000000000002", executor_id: "claude", agent_id: "claude", host_id: "mac-a" },
      { id: "lse_0000000000000003", executor_id: "claude", agent_id: "claude", host_id: "cloud" },
      { id: "lse_0000000000000004", executor_id: "muse", agent_id: "muse", host_id: null },
    ]);
    const { results: broken } = await db.prepare("PRAGMA foreign_key_check").all();
    expect(broken).toEqual([]);
  });

  it("Claude API は鍵のある台にだけ組む", async () => {
    const row = await db
      .prepare("SELECT needs FROM agents WHERE id = 'claude-api'")
      .first<{ needs: string }>();
    expect(JSON.parse(row?.needs ?? "[]")).toEqual([
      "tool:claude",
      "key:anthropic-api",
      "os:macos",
    ]);
  });
});

describe("migration 0036 (作業の条件を tool: の言葉にする)", () => {
  let mf: Miniflare;

  afterAll(async () => {
    await mf.dispose();
  });

  it("プロジェクトの既定の条件の unity・unreal・xcode を tool: にし、ほかの言葉は残す", async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { async fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "quartetto-migration-0036-test" },
    });
    const db = await mf.getD1Database("DB");
    await applyMigrations(db, (f) => f < "0036");
    const project = (id: string, config: unknown) =>
      db
        .prepare(
          "INSERT INTO projects (id, name, repo, config, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?)",
        )
        .bind(id, id, JSON.stringify(config), TS, TS)
        .run();
    await project("game", { default_requires: ["unity", "os:macos"], branch_policy: "pr" });
    await project("plain", { default_requires: [] });
    await project("none", {});
    await applyMigrations(db, (f) => f.startsWith("0036"));
    const config = async (id: string) =>
      JSON.parse(
        (
          await db
            .prepare("SELECT config FROM projects WHERE id = ?")
            .bind(id)
            .first<{ config: string }>()
        )?.config ?? "null",
      );
    expect(await config("game")).toEqual({
      default_requires: ["tool:unity", "os:macos"],
      branch_policy: "pr",
    });
    expect(await config("plain")).toEqual({ default_requires: [] });
    expect(await config("none")).toEqual({});
  });
});

it("初期登録は競合時に既存のホスト・AI・提供先・契約・プロジェクトを更新しない", async () => {
  const mf = new Miniflare({
    modules: true,
    script: "export default {}",
    d1Databases: { DB: "registration" },
  });
  try {
    const db = await mf.getD1Database("DB");
    await applyMigrations(db);
    const { req, put } = client(() => ({ DB: db, HUB_TOKEN: TOKEN }) as unknown as Env);
    const common = { name: "元の設定", max_concurrency: 2, sort_order: 2, enabled: true };
    const entries: Record<string, Record<string, unknown>> = {
      pools: { capacity: 2, description: "元の設定", paused_until: null },
      projects: projectBody("元の設定", "example/demo"),
      hosts: {
        ...common,
        start: "relay",
        one_lease_per_project: true,
        access_policy: null,
        config: { ssh_host: "desk", platform: "darwin", repo_root: "~/src" },
      },
      agents: {
        ...common,
        kind: "claude",
        needs: [],
        abilities: ["coding"],
        pool_id: "demo",
        config: {},
      },
      providers: {
        ...common,
        base_url: null,
        auth_env: "ANTHROPIC_API_KEY",
        api_key_file: "sample",
        model: null,
        pool_id: null,
      },
    };
    for (const [table, body] of Object.entries(entries)) {
      const path = `/v1/${table}/demo`;
      const send = (value: unknown) =>
        req(path, {
          method: "PUT",
          headers: { "If-None-Match": "*" },
          body: JSON.stringify(value),
        });
      const key = table === "pools" ? "description" : "name";
      const [one, two] = await Promise.all([send(body), send(body)]);
      expect([one.status, two.status].sort()).toEqual([200, 412]);
      const changed = { ...body, [key]: "変更" };
      expect((await send(changed)).status).toBe(412);
      const items = (await req(`/v1/${table}`)).body.items;
      expect(items[0]?.[key]).toBe("元の設定");
      expect((await put(path, changed)).body[key]).toBe("変更");
    }
  } finally {
    await mf.dispose();
  }
});
