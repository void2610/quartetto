import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env.js";
import { createApp } from "../src/index.js";

const TOKEN = "test-token";
let mf: Miniflare;
let env: Env;
const app = createApp();

async function req(
  path: string,
  init: RequestInit = {},
  withAuth = true,
): Promise<{ status: number; body: unknown }> {
  const headers = new Headers(init.headers);
  if (withAuth) headers.set("Authorization", `Bearer ${TOKEN}`);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const res = await app.request(path, { ...init, headers }, env);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  req(path, { method: "POST", body: JSON.stringify(body), headers });
const put = (path: string, body: unknown) =>
  req(path, { method: "PUT", body: JSON.stringify(body) });
const patch = (path: string, body: unknown) =>
  req(path, { method: "PATCH", body: JSON.stringify(body) });

let taskId = "";

async function makeExecutor(id: string, opts: Record<string, unknown> = {}): Promise<void> {
  const res = await put(`/v1/executors/${id}`, { kind: "claude-cloud", name: id, ...opts });
  expect(res.status).toBe(200);
}

async function makeProject(id: string, opts: Record<string, unknown> = {}): Promise<void> {
  const res = await put(`/v1/projects/${id}`, { name: id, ...opts });
  expect(res.status).toBe(200);
}

async function makeTask(opts: Record<string, unknown> = {}): Promise<string> {
  const res = await post("/v1/tasks", { title: "テストタスク", ...opts });
  expect(res.status).toBe(201);
  return (res.body as { id: string }).id;
}

async function makeLease(
  opts: Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
  return post("/v1/leases", opts);
}

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "quartetto-test" },
  });
  const db = await mf.getD1Database("DB");
  const sqlPath = join(dirname(fileURLToPath(import.meta.url)), "../migrations/0001_init.sql");
  const sql = await readFile(sqlPath, "utf8");
  // D1 の exec は複数行ステートメントを処理できないため、トリガーの BEGIN...END を保って分割し batch で適用する
  const statements: string[] = [];
  let current = "";
  let inTrigger = false;
  for (const line of sql.split("\n")) {
    current += `${line}\n`;
    if (/CREATE TRIGGER/i.test(line)) inTrigger = true;
    if (line.trimEnd().endsWith(";")) {
      if (inTrigger && !/^\s*END;/.test(line)) continue;
      inTrigger = false;
      statements.push(current.trim().replace(/;$/, ""));
      current = "";
    }
  }
  await db.batch(statements.filter((s) => s.length > 0).map((s) => db.prepare(s)));
  env = {
    DB: db,
    HUB_TOKEN: TOKEN,
    TS_OAUTH_CLIENT_ID: "cid",
    TS_OAUTH_CLIENT_SECRET: "csecret",
    TS_API_BASE: "https://ts.example",
  };
  await put("/v1/projects/demo", { name: "Demo", repo: "sample-team/demo" });
  await put("/v1/pools/claude-subscription", { capacity: 10, description: "subscription" });
  const task = await post("/v1/tasks", {
    project_id: "demo",
    title: "最初のタスク",
    requires: ["unity"],
  });
  expect(task.status).toBe(201);
  taskId = (task.body as { id: string }).id;
});

afterAll(async () => {
  await mf.dispose();
});

describe("health と認証 (H-03)", () => {
  it("health は認証なしで 200", async () => {
    const res = await req("/v1/health", {}, false);
    expect(res.status).toBe(200);
    expect((res.body as { ok: boolean }).ok).toBe(true);
  });
  it("トークンが無ければ 401 unauthorized", async () => {
    const res = await req("/v1/projects", {}, false);
    expect(res.status).toBe(401);
    expect((res.body as { error: { code: string } }).error.code).toBe("unauthorized");
  });
  it("トークンが違えば 401", async () => {
    const res = await app.request(
      "/v1/projects",
      { headers: { Authorization: "Bearer wrong" } },
      env,
    );
    expect(res.status).toBe(401);
  });
});

describe("Task の作成 (6.4, T-01)", () => {
  it("プロジェクトなしでも作れ、状態は自由なラベル", async () => {
    await makeProject("demo");
    taskId = await makeTask({ project_id: "demo" });
    const res = await post("/v1/tasks", { title: "自由ラベル", status: "waiting-human" });
    expect(res.status).toBe(201);
    expect((res.body as { status: string }).status).toBe("waiting-human");
    const bad = await post("/v1/tasks", { title: "x", status: "Invalid Label" });
    expect(bad.status).toBe(400);
  });
});

describe("Lease の取得 (6.5, 6.6)", () => {
  it("executor を指定して取得でき、lease.acquired イベントが付く", async () => {
    await makeExecutor("ex-a", { capabilities: ["coding"] });
    const res = await makeLease({ project_id: "demo", task_id: taskId, executor_id: "ex-a" });
    expect(res.status).toBe(201);
    const lease = res.body as { id: string; status: string };
    expect(lease.id).toMatch(/^lse_[0-9a-f]{16}$/);
    expect(lease.status).toBe("active");
    const events = await req(`/v1/events?task_id=${taskId}`);
    const types = (events.body as { items: { type: string }[] }).items.map((e) => e.type);
    expect(types).toContain("lease.acquired");
    const rel = await post(`/v1/leases/${lease.id}/release`, { reason: "done" });
    expect(rel.status).toBe(200);
    expect((rel.body as { status: string }).status).toBe("released");
    // すでに返していれば何もせず 200 (L-04)
    const rel2 = await post(`/v1/leases/${lease.id}/release`, { reason: "done" });
    expect(rel2.status).toBe(200);
    // 返した lease への PATCH は 409 lease_released
    const p = await patch(`/v1/leases/${lease.id}`, { external_ref_patch: { a: 1 } });
    expect(p.status).toBe(409);
    expect((p.body as { error: { code: string } }).error.code).toBe("lease_released");
  });

  it("requires を満たさなければ 409 requirements_unmet (L-03)", async () => {
    const res = await makeLease({
      project_id: "demo",
      executor_id: "ex-a",
      requires: ["unity"],
    });
    expect(res.status).toBe(409);
    expect((res.body as { error: { code: string } }).error.code).toBe("requirements_unmet");
  });

  it("無効化した executor は 409 executor_disabled", async () => {
    await makeExecutor("ex-off", { enabled: false });
    const res = await makeLease({ project_id: "demo", executor_id: "ex-off" });
    expect(res.status).toBe(409);
    expect((res.body as { error: { code: string } }).error.code).toBe("executor_disabled");
  });

  it("executor の上限で capacity_exceeded、返せば再び取れる", async () => {
    await makeExecutor("ex-one", { max_concurrency: 1 });
    const first = await makeLease({ project_id: "demo", executor_id: "ex-one" });
    expect(first.status).toBe(201);
    const second = await makeLease({ project_id: "demo", executor_id: "ex-one" });
    expect(second.status).toBe(409);
    expect((second.body as { error: { code: string } }).error.code).toBe("capacity_exceeded");
    await post(`/v1/leases/${(first.body as { id: string }).id}/release`, { reason: "done" });
    const third = await makeLease({ project_id: "demo", executor_id: "ex-one" });
    expect(third.status).toBe(201);
    await post(`/v1/leases/${(third.body as { id: string }).id}/release`, { reason: "done" });
  });

  it("pool の上限と停止 (C-02)", async () => {
    const pool = await put("/v1/pools/pool-x", { capacity: 1 });
    expect(pool.status).toBe(200);
    await makeExecutor("ex-p1", { pool_id: "pool-x" });
    await makeExecutor("ex-p2", { pool_id: "pool-x" });
    const first = await makeLease({ project_id: "demo", executor_id: "ex-p1" });
    expect(first.status).toBe(201);
    const second = await makeLease({ project_id: "demo", executor_id: "ex-p2" });
    expect(second.status).toBe(409);
    expect((second.body as { error: { code: string } }).error.code).toBe("capacity_exceeded");
    await post(`/v1/leases/${(first.body as { id: string }).id}/release`, { reason: "done" });
    // pool を停止すると pool_paused
    const future = new Date(Date.now() + 60 * 60_000).toISOString();
    await put("/v1/pools/pool-x", { paused_until: future });
    const paused = await makeLease({ project_id: "demo", executor_id: "ex-p1" });
    expect(paused.status).toBe(409);
    expect((paused.body as { error: { code: string } }).error.code).toBe("pool_paused");
    await put("/v1/pools/pool-x", { paused_until: null });
  });

  it("one_lease_per_project で project_busy (C-02, R-24)", async () => {
    await makeExecutor("ex-solo", { config: { one_lease_per_project: true } });
    const first = await makeLease({ project_id: "demo", executor_id: "ex-solo" });
    expect(first.status).toBe(201);
    const second = await makeLease({ project_id: "demo", executor_id: "ex-solo" });
    expect(second.status).toBe(409);
    expect((second.body as { error: { code: string } }).error.code).toBe("project_busy");
    await post(`/v1/leases/${(first.body as { id: string }).id}/release`, { reason: "done" });
  });

  it("executor を省くと候補順に取得し、全滅なら no_executor_available (L-02, C-03)", async () => {
    const res = await makeLease({ project_id: "demo", requires: ["coding"] });
    expect(res.status).toBe(201);
    await post(`/v1/leases/${(res.body as { id: string }).id}/release`, { reason: "done" });
    const none = await makeLease({ project_id: "demo", requires: ["agent:muse"] });
    expect(none.status).toBe(409);
    expect((none.body as { error: { code: string } }).error.code).toBe("no_executor_available");
  });

  it("project の default_requires が使われる (D-09)", async () => {
    await makeProject("pc", { config: { default_requires: ["unity"] } });
    await makeExecutor("ex-unity", { capabilities: ["unity:6000.3"] });
    const res = await makeLease({ project_id: "pc", executor_id: "ex-unity" });
    expect(res.status).toBe(201);
    await post(`/v1/leases/${(res.body as { id: string }).id}/release`, { reason: "done" });
    const unmet = await makeLease({ project_id: "pc", executor_id: "ex-a" });
    expect(unmet.status).toBe(409);
    expect((unmet.body as { error: { code: string } }).error.code).toBe("requirements_unmet");
  });
});

describe("候補選び (6.7)", () => {
  it("available と reason と使用数が付き、空き順で返る", async () => {
    const res = await req("/v1/candidates?project_id=demo&requires=coding");
    expect(res.status).toBe(200);
    const candidates = (
      res.body as {
        candidates: {
          executor_id: string;
          available: boolean;
          reason: string | null;
          executor_active: number;
        }[];
      }
    ).candidates;
    expect(candidates.map((c) => c.executor_id)).toContain("ex-a");
    expect(candidates.every((c) => c.executor_id !== "ex-off")).toBe(true);
    const first = candidates[0];
    expect(first?.available).toBe(true);
  });
});

describe("Artifact と PR (6.8)", () => {
  it("上書きで state が変われば artifact イベントが付き、prs に出る", async () => {
    const first = await put("/v1/artifacts", {
      kind: "pr",
      ref: "sample-team/demo#7",
      state: "open",
      task_id: taskId,
    });
    expect(first.status).toBe(200);
    const second = await put("/v1/artifacts", {
      kind: "pr",
      ref: "sample-team/demo#7",
      state: "ci_failing",
    });
    expect(second.status).toBe(200);
    expect((second.body as { id: string }).id).toBe((first.body as { id: string }).id);
    const events = await req(`/v1/events?task_id=${taskId}`);
    const artifactEvents = (
      events.body as { items: { type: string; payload: { to: string } }[] }
    ).items.filter((e) => e.type === "artifact");
    expect(artifactEvents.map((e) => e.payload.to)).toEqual(["open", "ci_failing"]);
    const prs = await req("/v1/prs?needs_attention=1");
    const refs = (prs.body as { items: { ref: string }[] }).items.map((p) => p.ref);
    expect(refs).toContain("sample-team/demo#7");
  });
});

describe("冪等キー (H-06)", () => {
  it("同じキーの再送は最初の応答を返し、Task は増えない", async () => {
    const before = await req("/v1/tasks");
    const countBefore = (before.body as { items: unknown[] }).items.length;
    const headers = { "Idempotency-Key": "test-key-1" };
    const a = await post("/v1/tasks", { project_id: "demo", title: "冪等タスク" }, headers);
    const b = await post("/v1/tasks", { project_id: "demo", title: "冪等タスク" }, headers);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect((a.body as { id: string }).id).toBe((b.body as { id: string }).id);
    const after = await req("/v1/tasks");
    expect((after.body as { items: unknown[] }).items.length).toBe(countBefore + 1);
  });
});

describe("記憶と FTS5 (V-08)", () => {
  it("memories_fts で検索でき、supersede で古い方が superseded になる", async () => {
    const created = await post("/v1/memories", {
      scope: "global",
      kind: "fact",
      content: "ビルドは夜に回す",
      source: "doc:test",
    });
    expect(created.status).toBe(201);
    const id = (created.body as { id: string }).id;
    const found = await req("/v1/memories?q=ビルド");
    expect((found.body as { items: { id: string }[] }).items.map((m) => m.id)).toContain(id);
    const replaced = await post(`/v1/memories/${id}/supersede`, {
      scope: "global",
      kind: "fact",
      content: "ビルドは朝に回す",
      source: "doc:test",
    });
    expect(replaced.status).toBe(201);
    const old = await req("/v1/memories?status=superseded");
    expect((old.body as { items: { id: string }[] }).items.map((m) => m.id)).toContain(id);
  });
});

describe("文脈ダイジェスト (6.9)", () => {
  it("decision が含まれる", async () => {
    await post("/v1/memories", {
      scope: "global",
      kind: "decision",
      content: "言語は TypeScript にする",
      source: "user",
      quote: "TypeScriptで",
    });
    const res = await req("/v1/context?max_chars=8000");
    const body = res.body as { text: string; truncated: boolean };
    expect(body.text).toContain("言語は TypeScript にする");
    expect(body.text).toContain("TypeScriptで");
  });
});

describe("Tailscale 一時キー (H-08)", () => {
  it("Tailscale API をモックしてキーを返し、発行イベントにはキーを含めない", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/api/v2/oauth/token")) {
        return new Response(JSON.stringify({ access_token: "at" }), { status: 200 });
      }
      if (url.endsWith("/api/v2/tailnet/-/keys")) {
        return new Response(JSON.stringify({ key: "tskey-auth-xxxx" }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const res = await post("/v1/tailscale/auth-key", {});
      expect(res.status).toBe(200);
      expect((res.body as { key: string }).key).toBe("tskey-auth-xxxx");
      const events = await req("/v1/events?after=0&limit=500");
      const issued = (events.body as { items: { type: string; payload: unknown }[] }).items.filter(
        (e) => e.type === "tailscale.key_issued",
      );
      expect(issued.length).toBe(1);
      expect(JSON.stringify(issued[0]?.payload)).not.toContain("tskey-auth-xxxx");
      const second = await post("/v1/tailscale/auth-key", {});
      expect(second.status).toBe(429);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("検証エラー (6.8)", () => {
  it("不正な入力は 400 validation_failed", async () => {
    const res = await post("/v1/tasks", { project_id: "demo" });
    expect(res.status).toBe(400);
    expect((res.body as { error: { code: string } }).error.code).toBe("validation_failed");
  });
  it("無いものは 404 not_found", async () => {
    const res = await req("/v1/tasks/tsk_0000000000000000");
    expect(res.status).toBe(404);
  });
});
