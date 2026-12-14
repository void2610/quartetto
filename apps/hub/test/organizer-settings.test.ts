import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { applyMigrations } from "./read-cost.js";

const TOKEN = "test-token";
const RELAY_TOKEN = "relay-token";
const app = createApp();

// biome-ignore lint/suspicious/noExplicitAny: 応答の形をテストごとに読むため
type Body = any;

describe("整理役の設定 (organizer_settings)", () => {
  let mf: Miniflare;
  let env: Env;

  const req = async (path: string, init: RequestInit = {}, token = TOKEN) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    if (init.body) headers.set("Content-Type", "application/json");
    const res = await app.request(path, { ...init, headers }, env);
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as Body };
  };
  const put = (path: string, body: unknown, token?: string) =>
    req(path, { method: "PUT", body: JSON.stringify(body) }, token);

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { async fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "organizer-settings-test" },
    });
    const db = await mf.getD1Database("DB");
    await applyMigrations(db);
    env = {
      DB: db,
      HUB_TOKEN: TOKEN,
      RELAY_AGENT_TOKENS: JSON.stringify({ "host-a": RELAY_TOKEN }),
    } as Env;
    expect(
      (
        await put("/v1/hosts/host-a", {
          name: "host-a",
          start: "relay",
          max_concurrency: null,
          one_lease_per_project: false,
          access_policy: null,
          config: { ssh_host: "host-a", platform: "darwin", repo_root: "~/src" },
          enabled: true,
          sort_order: 10,
        })
      ).status,
    ).toBe(200);
    await db
      .prepare("UPDATE hosts SET labels = ? WHERE id = 'host-a'")
      .bind(JSON.stringify(["tool:claude", "key:provider-a"]))
      .run();
    for (const [id, kind] of [
      ["worker-a", "claude"],
      ["claude-api", "claude-api"],
    ] as const) {
      expect(
        (
          await put(`/v1/agents/${id}`, {
            kind,
            name: id,
            pool_id: null,
            needs: ["tool:claude"],
            abilities: [],
            max_concurrency: null,
            config: kind === "claude-api" ? { cli_path: "~/.local/bin/claude" } : {},
            enabled: true,
            sort_order: 10,
          })
        ).status,
      ).toBe(200);
    }
    expect(
      (
        await put("/v1/providers/provider-a", {
          name: "provider-a",
          pool_id: null,
          base_url: "https://example.com/api",
          auth_env: "ANTHROPIC_AUTH_TOKEN",
          api_key_file: "~/.config/quartetto/keys/provider-a",
          model: "provider-a/model",
          max_concurrency: null,
          enabled: true,
          sort_order: 10,
        })
      ).status,
    ).toBe(200);
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it("未設定のとき GET は3つとも null を返す", async () => {
    const res = await req("/v1/organizer/settings");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ agent_id: null, provider_id: null, host_id: null });
  });

  it("候補に出る組を PUT で保存でき、GET で同じ組が返る", async () => {
    const settings = { agent_id: "claude-api", provider_id: "provider-a", host_id: "host-a" };
    const saved = await put("/v1/organizer/settings", settings);
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual(settings);
    const res = await req("/v1/organizer/settings");
    expect(res.status).toBe(200);
    expect(res.body).toEqual(settings);
  });

  it("候補に出ない組の PUT は 422 で断られ、表は変わらない", async () => {
    for (const settings of [
      { agent_id: "worker-a", provider_id: "provider-a", host_id: "host-a" },
      { agent_id: "claude-api", provider_id: null, host_id: "host-a" },
      { agent_id: "missing", provider_id: null, host_id: null },
    ]) {
      const res = await put("/v1/organizer/settings", settings);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("not_a_candidate");
      expect(res.body.error.message).toContain("候補にありません");
    }
    const res = await req("/v1/organizer/settings");
    expect(res.body).toEqual({
      agent_id: "claude-api",
      provider_id: "provider-a",
      host_id: "host-a",
    });
  });

  it("台のトークンでは書けない", async () => {
    const res = await put(
      "/v1/organizer/settings",
      { agent_id: null, provider_id: null, host_id: null },
      RELAY_TOKEN,
    );
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("forbidden");
  });

  it("3つとも null の PUT で既定に戻せる", async () => {
    const settings = { agent_id: null, provider_id: null, host_id: null };
    const saved = await put("/v1/organizer/settings", settings);
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual(settings);
    const res = await req("/v1/organizer/settings");
    expect(res.status).toBe(200);
    expect(res.body).toEqual(settings);
  });
});
