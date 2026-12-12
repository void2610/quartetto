import { GUARD_EVENT, GUARD_HISTORY_LIMIT } from "@quartetto/core/pure/guard-rules";
import { Miniflare } from "miniflare";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createConsoleService } from "../src/console-service.js";
import { addEvent } from "../src/db/helpers.js";
import type { Env } from "../src/env.js";
import { computeCandidates } from "../src/routes/leases.js";
import { executorBody, projectBody } from "./fixtures.js";
import { applyMigrations, queryPlan, recordReads } from "./read-cost.js";

// 台とエージェントの決まりを、エージェントをまたいで lease の取得に効かせる (docs/design/agents-hosts.md)
const TOKEN = "test-token";
const app = createApp();

// biome-ignore lint/suspicious/noExplicitAny: 応答の形をテストごとに読むため
type Body = any;

describe("台とエージェントの同時に動かせる数と同じプロジェクト", () => {
  let mf: Miniflare | null = null;
  let env: Env;
  let db: D1Database;
  let seq = 0;

  const req = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${TOKEN}`);
    if (init.body) headers.set("Content-Type", "application/json");
    const res = await app.request(path, { ...init, headers }, env);
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as Body };
  };
  const put = (path: string, body: unknown) =>
    req(path, { method: "PUT", body: JSON.stringify(body) });
  const lease = (body: Record<string, unknown>) =>
    req("/v1/leases", { method: "POST", body: JSON.stringify({ requires: [], ...body }) });

  const agent = (id: string, kind: string, needs: string[], max: number | null, config = {}) =>
    put(`/v1/agents/${id}`, {
      kind,
      name: id,
      pool_id: null,
      needs,
      abilities: ["coding"],
      max_concurrency: max,
      config,
      enabled: true,
      sort_order: 10,
    });

  beforeEach(async () => {
    await mf?.dispose();
    seq += 1;
    mf = new Miniflare({
      modules: true,
      script: "export default { async fetch() { return new Response('ok'); } }",
      d1Databases: { DB: `host-limits-test-${seq}` },
    });
    db = await mf.getD1Database("DB");
    await applyMigrations(db);
    env = { DB: db, HUB_TOKEN: TOKEN } as Env;
    for (const id of ["game", "tool"]) {
      expect((await put(`/v1/projects/${id}`, projectBody(id, null))).status).toBe(200);
    }
    expect((await agent("claude", "claude", ["tool:claude"], null)).status).toBe(200);
    expect((await agent("muse", "muse", ["reach:ssh"], null, { control_host: "mac" })).status).toBe(
      200,
    );
    expect(
      (await agent("conductor", "conductor", ["tool:claude"], null, { relay_host: "mac" })).status,
    ).toBe(200);
    expect(
      (
        await agent("claude-api", "claude-api", ["tool:claude", "os:macos"], 1, {
          cli_path: "/bin/claude",
        })
      ).status,
    ).toBe(200);
    const host = await put("/v1/hosts/mac", {
      name: "mac",
      start: "relay",
      max_concurrency: 2,
      one_lease_per_project: true,
      access_policy: "Unity を使ってよい",
      config: { ssh_host: "mac", platform: "darwin", repo_root: "~/src" },
      enabled: true,
      sort_order: 10,
    });
    expect(host.status).toBe(200);
    await db
      .prepare("UPDATE hosts SET labels = ? WHERE id = 'mac'")
      .bind(JSON.stringify(["os:macos", "tool:claude", "reach:ssh", "key:anthropic-api"]))
      .run();
    expect(
      (
        await put("/v1/providers/anthropic", {
          name: "Anthropic",
          pool_id: null,
          base_url: null,
          auth_env: "ANTHROPIC_API_KEY",
          api_key_file: "~/.config/claude-sdk-chat/config.json",
          model: null,
          max_concurrency: null,
          enabled: true,
          sort_order: 10,
        })
      ).status,
    ).toBe(200);
    // 実行先の行はどれも、どのエージェントがどの台で動くかを指す (Muse は lease ごとに台を受ける)
    const rows: [string, string, string, string | null][] = [
      ["claude-mac", "claude-local", "claude", "mac"],
      ["api-mac", "claude-local", "claude-api", "mac"],
      ["conductor", "conductor", "conductor", "mac"],
      ["muse", "muse", "muse", null],
    ];
    for (const [id, kind, agentId, hostId] of rows) {
      const config =
        kind === "conductor" ? { relay_host: "mac", one_lease_per_project: false } : {};
      expect((await put(`/v1/executors/${id}`, executorBody(kind, id, { config }))).status).toBe(
        200,
      );
      await db
        .prepare("UPDATE executors SET agent_id = ?, host_id = ? WHERE id = ?")
        .bind(agentId, hostId, id)
        .run();
    }
  });

  afterAll(async () => {
    await mf?.dispose();
  });

  it("Claude が台で動かしているプロジェクトは、Muse でも同じ台では取れない", async () => {
    expect((await lease({ project_id: "game", executor_id: "claude-mac" })).status).toBe(201);
    const res = await lease({ project_id: "game", executor_id: "muse", host_id: "mac" });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("project_busy");
    expect(res.body.error.details.host_id).toBe("mac");
    expect((await lease({ project_id: "tool", executor_id: "muse", host_id: "mac" })).status).toBe(
      201,
    );
  });

  it("台の同時に動かせる数は、エージェントをまたいで数える", async () => {
    expect((await lease({ project_id: "game", executor_id: "muse", host_id: "mac" })).status).toBe(
      201,
    );
    expect((await lease({ project_id: "tool", executor_id: "claude-mac" })).status).toBe(201);
    await put("/v1/projects/third", projectBody("third", null));
    const res = await lease({ project_id: "third", executor_id: "api-mac" });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("capacity_exceeded");
    expect(res.body.error.details.host).toEqual({ id: "mac", active: 2, max: 2 });
  });

  it("Conductor の作業の lease は、台の空きにも同じプロジェクトにも数えない", async () => {
    expect((await lease({ project_id: "game", executor_id: "conductor" })).status).toBe(201);
    expect((await lease({ project_id: "tool", executor_id: "conductor" })).status).toBe(201);
    expect((await lease({ project_id: "game", executor_id: "claude-mac" })).status).toBe(201);
    expect((await lease({ project_id: "tool", executor_id: "muse", host_id: "mac" })).status).toBe(
      201,
    );
    const hosts = await req("/v1/hosts/mac");
    expect(hosts.body.active).toBe(4);
  });

  it("エージェントの同時に動かせる数は、台をまたいで数える", async () => {
    expect((await lease({ project_id: "game", executor_id: "api-mac" })).status).toBe(201);
    const res = await lease({ project_id: "tool", executor_id: "api-mac" });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("capacity_exceeded");
    expect(res.body.error.details.agent).toEqual({ id: "claude-api", active: 1, max: 1 });
  });

  it("使わないにした台とエージェントでは取れない", async () => {
    await db.prepare("UPDATE hosts SET enabled = 0 WHERE id = 'mac'").run();
    const host = await lease({ project_id: "game", executor_id: "claude-mac" });
    expect([host.status, host.body.error.code]).toEqual([409, "host_disabled"]);
    await db.prepare("UPDATE hosts SET enabled = 1 WHERE id = 'mac'").run();
    await db.prepare("UPDATE agents SET enabled = 0 WHERE id = 'claude'").run();
    const agentOff = await lease({ project_id: "game", executor_id: "claude-mac" });
    expect([agentOff.status, agentOff.body.error.code]).toEqual([409, "agent_disabled"]);
  });

  it("候補には、台とエージェントの決まりで取れない理由を出す", async () => {
    expect((await lease({ project_id: "game", executor_id: "muse", host_id: "mac" })).status).toBe(
      201,
    );
    const res = await req("/v1/candidates?requires=&project_id=game");
    expect(res.status).toBe(200);
    const byId = Object.fromEntries(
      res.body.candidates.map(
        (c: { executor_id: string; reason: string | null; host_id: string | null }) => [
          c.executor_id,
          [c.reason, c.host_id],
        ],
      ),
    );
    expect(byId.claude).toEqual(["project_busy", "mac"]);
    expect(byId.conductor).toEqual([null, "mac"]);
  });
  it("候補は台の組み合わせをまとめて読み、最後の枠を同時に取っても片方だけが成功する", async () => {
    await db.prepare("UPDATE hosts SET max_concurrency=1 WHERE id='mac'").run();
    const recorder = recordReads(db);
    await computeCandidates(recorder.db, [], "game");
    const lookup = recorder.records.find((r) => r.sql.includes("FROM decisions"));
    if (!lookup) throw new Error("空きの問い合わせがありません");
    const plan = await queryPlan(db, lookup.sql, lookup.binds);
    expect(plan).toContain("leases_host_active");
    expect(plan).toContain("leases_agent_active");
    expect(recorder.records).toHaveLength(4);
    expect(lookup.rowsRead).toBeLessThan(100);
    const attempts = await Promise.all(
      ["game", "tool"].map((project_id) =>
        lease({ project_id, executor_id: "muse", host_id: "mac" }),
      ),
    );
    expect(attempts.map((r) => r.status).sort()).toEqual([201, 409]);
    const [candidate] = (await computeCandidates(db, [], "game")).filter(
      (c) => c.agent_id === "claude" && c.host_id === "mac",
    );
    const failed = await lease({ project_id: "game", executor_id: "claude-mac" });
    expect(candidate?.reason).toBe("capacity_exceeded");
    expect(failed.body.error.code).toBe(candidate?.reason);
  });

  it("Conductor 詳細だけが索引から直近の拒否を読み、入力や未知の識別子は返さない", async () => {
    expect(
      (
        await req("/v1/events", {
          method: "POST",
          body: JSON.stringify({
            type: GUARD_EVENT,
            payload: { rule: "G-17", command: "private" },
          }),
        })
      ).status,
    ).toBe(201);
    await addEvent(db, {}, GUARD_EVENT, { rule: "unknown" });
    const recorder = recordReads(db);
    const api = createConsoleService(recorder.db);
    expect((await api.agent("claude")).guard_history).toBeUndefined();
    expect(recorder.records.some((r) => r.binds.includes(GUARD_EVENT))).toBe(false);
    const detail = await api.agent("conductor");
    expect(detail.guard_history).toEqual([{ rule: "G-17", created_at: expect.any(String) }]);
    const lookup = recorder.records.find((r) => r.binds.includes(GUARD_EVENT));
    if (!lookup) throw new Error("履歴の問い合わせがありません");
    expect(lookup.binds).toContain(GUARD_HISTORY_LIMIT);
    expect(await queryPlan(db, lookup.sql, lookup.binds)).toContain("events_type_created");
  });
});
