import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { projectBody } from "./fixtures.js";
import { applyMigrations } from "./read-cost.js";

// 案A の段3: 提供先 (providers) の入口と、agents + providers 起点の配り先・lease 取得
const TOKEN = "test-token";
const app = createApp();

// biome-ignore lint/suspicious/noExplicitAny: 応答の形をテストごとに読むため
type Body = any;

describe("providers と agents 起点の lease (案A の段3)", () => {
  let mf: Miniflare;
  let db: D1Database;
  let env: Env;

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
  const put = (path: string, body: unknown) =>
    req(path, { method: "PUT", body: JSON.stringify(body) });
  const patch = (path: string, body: unknown) =>
    req(path, { method: "PATCH", body: JSON.stringify(body) });

  const providerBody = (extra: Record<string, unknown> = {}) => ({
    name: "provider",
    pool_id: null,
    base_url: "https://example.com/api",
    auth_env: "ANTHROPIC_AUTH_TOKEN",
    api_key_file: "~/.config/quartetto/keys/provider",
    model: "provider/model",
    max_concurrency: 1,
    enabled: true,
    sort_order: 10,
    ...extra,
  });

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { async fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "providers-test" },
    });
    db = await mf.getD1Database("DB");
    await applyMigrations(db);
    env = { DB: db, HUB_TOKEN: TOKEN } as Env;
    expect((await put("/v1/projects/game", projectBody("Game", null))).status).toBe(200);
    expect(
      (
        await put("/v1/pools/claude-api", {
          capacity: null,
          paused_until: null,
          description: "Anthropic のクレジット",
        })
      ).status,
    ).toBe(200);
    const relay = { ssh_host: "mac-a", platform: "darwin", repo_root: "~/src" };
    for (const [id, sort] of [
      ["mac-a", 10],
      ["mac-b", 20],
    ] as const) {
      expect(
        (
          await put(`/v1/hosts/${id}`, {
            name: id,
            start: "relay",
            max_concurrency: null,
            one_lease_per_project: false,
            access_policy: null,
            config: relay,
            enabled: true,
            sort_order: sort,
          })
        ).status,
      ).toBe(200);
    }
    const keys = ["key:tokenharbor", "key:openrouter", "key:zai", "key:codex"];
    await db
      .prepare("UPDATE hosts SET labels = ? WHERE id = 'mac-a'")
      .bind(
        JSON.stringify([
          "os:macos",
          "tool:claude",
          "tool:codex",
          "reach:ssh",
          "key:anthropic-api",
          ...keys,
        ]),
      )
      .run();
    await db
      .prepare("UPDATE hosts SET labels = ? WHERE id = 'mac-b'")
      .bind(JSON.stringify(["os:macos", "tool:claude", "tool:codex", "reach:ssh", ...keys]))
      .run();
    expect(
      (
        await put("/v1/agents/api-worker", {
          kind: "claude-api",
          name: "Claude API",
          pool_id: null,
          needs: ["tool:claude", "os:macos"],
          abilities: ["coding", "see:image"],
          max_concurrency: null,
          config: { cli_path: "~/.local/bin/claude" },
          enabled: true,
          sort_order: 30,
        })
      ).status,
    ).toBe(200);
    const providers: [string, Record<string, unknown>][] = [
      [
        "anthropic",
        providerBody({
          name: "Anthropic",
          pool_id: "claude-api",
          base_url: null,
          auth_env: "ANTHROPIC_API_KEY",
          api_key_file: "~/.config/claude-sdk-chat/config.json",
          model: null,
          sort_order: 10,
        }),
      ],
      [
        "tokenharbor",
        providerBody({
          name: "Token Harbor",
          api_key_file: "~/.config/quartetto/keys/tokenharbor",
          sort_order: 20,
        }),
      ],
      [
        "openrouter",
        providerBody({
          name: "OpenRouter",
          api_key_file: "~/.config/quartetto/keys/openrouter",
          sort_order: 30,
        }),
      ],
      [
        "zai",
        providerBody({
          name: "Z.AI",
          api_key_file: "~/.config/quartetto/keys/zai",
          sort_order: 40,
        }),
      ],
    ];
    for (const [id, body] of providers) {
      expect((await put(`/v1/providers/${id}`, body)).status).toBe(200);
    }
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it("候補に API エージェントが提供先ごとに出て、鍵のあるホストにだけ割り当てられる", async () => {
    const res = await req("/v1/candidates?project_id=game&requires=coding");
    expect(res.status).toBe(200);
    const list = (res.body.candidates as Body[]).filter((c) => c.agent_id === "api-worker");
    expect(list.map((c) => `${c.provider_id}@${c.host_id}`)).toEqual([
      "anthropic@mac-a",
      "tokenharbor@mac-a",
      "tokenharbor@mac-b",
      "openrouter@mac-a",
      "openrouter@mac-b",
      "zai@mac-a",
      "zai@mac-b",
    ]);
    expect(list.every((c) => c.available)).toBe(true);
  });

  it("agent_id と provider_id で lease が取れ、提供先が lease に残る", async () => {
    const res = await post("/v1/leases", {
      project_id: "game",
      agent_id: "api-worker",
      provider_id: "openrouter",
      requires: ["coding"],
    });
    expect(res.status).toBe(201);
    expect([res.body.agent_id, res.body.provider_id, res.body.host_id]).toEqual([
      "api-worker",
      "openrouter",
      "mac-a",
    ]);
    const listed = await req("/v1/leases?provider_id=openrouter&status=active");
    expect(listed.body.items.map((l: Body) => l.id)).toContain(res.body.id);
    await post(`/v1/leases/${res.body.id}/release`, {});
  });

  it("登録 ID が種類と違っても provider_id だけで選べる", async () => {
    const res = await post("/v1/leases", {
      project_id: "game",
      provider_id: "zai",
      requires: ["coding"],
    });
    expect(res.status).toBe(201);
    expect([res.body.agent_id, res.body.provider_id]).toEqual(["api-worker", "zai"]);
    await post(`/v1/leases/${res.body.id}/release`, {});
    const anthropic = await post("/v1/leases", {
      project_id: "game",
      agent_id: "api-worker",
      requires: ["coding"],
    });
    expect(anthropic.status).toBe(201);
    expect(anthropic.body.provider_id).toBe("anthropic");
    await post(`/v1/leases/${anthropic.body.id}/release`, {});
  });

  it("提供先を省くと優先の順に選び、使わない提供先は理由付きで出る", async () => {
    expect(
      (
        await put(
          "/v1/providers/anthropic",
          providerBody({
            name: "Anthropic",
            pool_id: "claude-api",
            base_url: null,
            auth_env: "ANTHROPIC_API_KEY",
            api_key_file: "~/.config/claude-sdk-chat/config.json",
            model: null,
            enabled: false,
            sort_order: 10,
          }),
        )
      ).status,
    ).toBe(200);
    try {
      const list = (await req("/v1/candidates?project_id=game&requires=coding")).body
        .candidates as Body[];
      const anthropic = list.find((c) => c.provider_id === "anthropic");
      expect([anthropic.available, anthropic.reason]).toEqual([false, "provider_disabled"]);
      const res = await post("/v1/leases", {
        project_id: "game",
        agent_id: "api-worker",
        requires: ["coding"],
      });
      expect(res.status).toBe(201);
      expect(res.body.provider_id).toBe("tokenharbor");
      await post(`/v1/leases/${res.body.id}/release`, {});
      const denied = await post("/v1/leases", {
        project_id: "game",
        agent_id: "api-worker",
        provider_id: "anthropic",
        host_id: "mac-a",
        requires: ["coding"],
      });
      expect(denied.status).toBe(409);
      expect(denied.body.error.code).toBe("provider_disabled");
    } finally {
      await put(
        "/v1/providers/anthropic",
        providerBody({
          name: "Anthropic",
          pool_id: "claude-api",
          base_url: null,
          auth_env: "ANTHROPIC_API_KEY",
          api_key_file: "~/.config/claude-sdk-chat/config.json",
          model: null,
          sort_order: 10,
        }),
      );
    }
  });

  it("providers の検証と優先の順の変更", async () => {
    const noModel = await put("/v1/providers/bad", providerBody({ model: null }));
    expect(noModel.status).toBe(400);
    expect(noModel.body.error.details.missing).toEqual(["model"]);
    const badUrl = await put("/v1/providers/bad", providerBody({ base_url: "not-a-url" }));
    expect(badUrl.status).toBe(400);
    expect(badUrl.body.error.details.missing).toEqual(["base_url"]);
    const badPool = await put("/v1/providers/bad", providerBody({ pool_id: "nope" }));
    expect(badPool.status).toBe(404);
    expect((await patch("/v1/providers/zai", { sort_order: 15 })).status).toBe(200);
    const items = (await req("/v1/providers")).body.items as Body[];
    expect(items.map((p) => p.id)).toEqual(["anthropic", "zai", "tokenharbor", "openrouter"]);
    expect((await patch("/v1/providers/zai", { sort_order: 40 })).status).toBe(200);
    expect((await req("/v1/providers/nope")).status).toBe(404);
  });

  it("新しい提供先は 1 行足すだけで候補に出て lease が取れる", async () => {
    expect(
      (
        await put(
          "/v1/providers/new-provider",
          providerBody({
            name: "New Provider",
            base_url: "https://new.example/anthropic",
            api_key_file: "openrouter",
            model: "new/model",
            sort_order: 5,
          }),
        )
      ).status,
    ).toBe(200);
    const list = (await req("/v1/candidates?project_id=game&requires=coding")).body
      .candidates as Body[];
    const mine = list.filter((c) => c.provider_id === "new-provider");
    expect(mine.map((c) => `${c.host_id}:${c.available}`)).toEqual(["mac-a:true", "mac-b:true"]);
    const res = await post("/v1/leases", {
      project_id: "game",
      agent_id: "api-worker",
      provider_id: "new-provider",
      requires: ["coding"],
    });
    expect(res.status).toBe(201);
    expect(res.body.provider_id).toBe("new-provider");
    await post(`/v1/leases/${res.body.id}/release`, {});
  });

  it("新しいエージェントは 1 行足すだけで候補に出て lease が取れる (Codex)", async () => {
    expect(
      (
        await put("/v1/agents/codex", {
          kind: "codex",
          name: "Codex",
          pool_id: null,
          needs: ["tool:codex"],
          abilities: ["coding"],
          max_concurrency: null,
          config: { cli_path: "codex", model: null },
          enabled: true,
          sort_order: 25,
        })
      ).status,
    ).toBe(200);
    const list = (await req("/v1/candidates?project_id=game&requires=coding")).body
      .candidates as Body[];
    expect(
      list.filter((c) => c.agent_id === "codex").map((c) => `${c.host_id}:${c.available}`),
    ).toEqual(["mac-a:true", "mac-b:true"]);
    const invalid = await post("/v1/leases", {
      project_id: "game",
      agent_id: "codex",
      provider_id: "zai",
    });
    expect(invalid.body.error.code).toBe("validation_failed");
    const res = await post("/v1/leases", {
      project_id: "game",
      agent_id: "codex",
      requires: ["coding"],
    });
    expect(res.status).toBe(201);
    expect([res.body.agent_id, res.body.provider_id, res.body.host_id]).toEqual([
      "codex",
      null,
      "mac-a",
    ]);
    await post(`/v1/leases/${res.body.id}/release`, {});
  });
});
