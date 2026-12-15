import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createConsoleService } from "../src/console-service.js";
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
      START_RUNNER_HOST: "host-a",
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

  it("Runner の登録が外れた担当は選択を保持し、API と Console で新規の割り当てを断る", async () => {
    const current = { agent_id: "claude-api", provider_id: "provider-a", host_id: "host-a" };
    expect((await put("/v1/organizer/settings", current)).status).toBe(200);
    const previous = env.START_RUNNER_HOST;
    try {
      env.START_RUNNER_HOST = "host-b";
      const service = createConsoleService(env.DB, { runners: ["host-b"] });
      const { organizer } = await service.memoryData();
      expect(organizer?.settings).toMatchObject(current);
      expect(organizer?.choices).toContainEqual(
        expect.objectContaining({ ...current, available: false }),
      );
      expect(organizer?.waiting_reason).toBeTruthy();
      expect((await put("/v1/organizer/settings", current)).status).toBe(422);
      expect(await service.updateOrganizerSettings(current)).toMatchObject({
        ok: false,
        status: 422,
      });
    } finally {
      env.START_RUNNER_HOST = previous;
    }
  });

  it("Relay の鍵では書けない", async () => {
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

  it("Console の記憶の画面へ、設定と起こせる組と前回の担当・失敗を返す", async () => {
    const service = createConsoleService(env.DB, { runners: ["host-a"] });
    const settings = { agent_id: "claude-api", provider_id: "provider-a", host_id: "host-a" };
    const saved = await service.updateOrganizerSettings(settings);
    expect(saved.ok).toBe(true);
    if (saved.ok) expect(saved.settings.updated_at).toBeTruthy();

    await env.DB.prepare(
      "INSERT INTO artifacts (id, task_id, lease_id, kind, ref, state, data, created_at, updated_at) VALUES (?, NULL, NULL, 'organizer_run', ?, NULL, ?, ?, ?)",
    )
      .bind(
        "art_organizer_run_a",
        "organizer-run-a",
        JSON.stringify({
          trigger: "daily",
          changed: [{}, {}, {}],
          reviews: [{}],
          agent: settings,
        }),
        "2026-12-03T07:00:00.000Z",
        "2026-12-03T07:00:00.000Z",
      )
      .run();
    const data = await service.memoryData();
    expect(data.organizer?.settings).toMatchObject(settings);
    expect(data.organizer?.choices).toContainEqual({
      ...settings,
      label: "provider-a × host-a",
      available: true,
    });
    expect(data.organizer?.choices?.some((c) => c.label === "worker-a × host-a")).toBe(false);
    expect(data.organizer?.waiting_reason).toBeNull();
    expect(data.organizer?.run_agent).toBe("provider-a × host-a");
    expect(data.organizer?.run_failed).toBe(false);
    expect(data.organizer?.run_error).toBeNull();
    expect(data.organizer?.changed).toBe(3);
    expect(data.organizer?.reviews).toBe(1);
  });

  it("候補に出ない組の Console からの保存は 422 の結果で返し、表は変わらない", async () => {
    const service = createConsoleService(env.DB, { runners: ["host-a"] });
    const result = await service.updateOrganizerSettings({
      agent_id: "missing",
      provider_id: null,
      host_id: null,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(422);
      expect(result.error).toContain("候補にありません");
    }
    const data = await service.memoryData();
    expect(data.organizer?.settings).toMatchObject({
      agent_id: "claude-api",
      provider_id: "provider-a",
      host_id: "host-a",
    });
  });

  it("通常の作業には使えても整理役には対応しない担当は選べず、保存済みなら理由を表示する", async () => {
    const service = createConsoleService(env.DB, { runners: ["host-a"] });
    const settings = { agent_id: "worker-a", provider_id: null, host_id: "host-a" };
    const before = await req("/v1/organizer/settings");
    const saved = await put("/v1/organizer/settings", settings);
    expect(saved.status).toBe(422);
    expect(saved.body.error.code).toBe("not_a_candidate");
    expect(saved.body.error.message).toContain("記憶の整理に対応していません");
    expect((await req("/v1/organizer/settings")).body).toEqual(before.body);
    await env.DB.prepare(
      "UPDATE organizer_settings SET agent_id='worker-a',provider_id=NULL,host_id='host-a'",
    ).run();
    try {
      const data = await service.memoryData();
      expect(data.organizer?.choices).toContainEqual({
        ...settings,
        label: "worker-a × host-a",
        available: false,
      });
      expect(data.organizer?.waiting_reason).toBe(saved.body.error.message);
    } finally {
      await put("/v1/organizer/settings", before.body);
    }
  });

  it("選んだ組が起こせなくなると、選択を残して待機の理由を返す", async () => {
    const service = createConsoleService(env.DB, { runners: ["host-a"] });
    await env.DB.prepare("UPDATE providers SET enabled = 0 WHERE id = 'provider-a'").run();
    try {
      const data = await service.memoryData();
      expect(data.organizer?.choices).toContainEqual({
        agent_id: "claude-api",
        provider_id: "provider-a",
        host_id: "host-a",
        label: "provider-a × host-a",
        available: false,
      });
      expect(data.organizer?.waiting_reason).toBe("provider-a は使わない設定です");
    } finally {
      await env.DB.prepare("UPDATE providers SET enabled = 1 WHERE id = 'provider-a'").run();
    }
  });

  it("前回の失敗と担当が data にあれば返し、無ければ出さない形にする", async () => {
    const service = createConsoleService(env.DB, { runners: ["host-a"] });
    const insertRun = async (id: string, at: string, data: Record<string, unknown>) => {
      await env.DB.prepare(
        "INSERT INTO artifacts (id, task_id, lease_id, kind, ref, state, data, created_at, updated_at) VALUES (?, NULL, NULL, 'organizer_run', ?, NULL, ?, ?, ?)",
      )
        .bind(id, id, JSON.stringify(data), at, at)
        .run();
    };
    await insertRun("art_organizer_run_b", "2026-12-03T08:00:00.000Z", {
      trigger: "now",
      agent: "worker-a × host-a",
      error: "HTTP 502 で止まりました",
    });
    const failed = await service.memoryData();
    expect(failed.organizer?.run_agent).toBe("worker-a × host-a");
    expect(failed.organizer?.run_failed).toBe(true);
    expect(failed.organizer?.run_error).toBe("HTTP 502 で止まりました");

    await insertRun("art_organizer_run_c", "2026-12-03T09:00:00.000Z", {
      trigger: "now",
      changed: [],
      reviews: [],
    });
    const plain = await service.memoryData();
    expect(plain.organizer?.run_agent).toBeNull();
    expect(plain.organizer?.run_failed).toBe(false);
    expect(plain.organizer?.run_error).toBeNull();
  });
});
