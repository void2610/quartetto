import { readFile } from "node:fs/promises";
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
let runSeq = 0;

async function makeExecutor(id: string, opts: Record<string, unknown> = {}): Promise<void> {
  const res = await put(`/v1/executors/${id}`, { kind: "claude-cloud", name: id, ...opts });
  expect(res.status).toBe(200);
}

async function makeRun(executorId: string): Promise<string> {
  const res = await post("/v1/runs", { task_id: taskId, executor_id: executorId });
  expect(res.status).toBe(201);
  return (res.body as { id: string }).id;
}

async function transition(runId: string, to: string, extra: Record<string, unknown> = {}) {
  return post(`/v1/runs/${runId}/transition`, { to, ...extra });
}

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "quartetto-test" },
  });
  const db = await mf.getD1Database("DB");
  const sql = await readFile(new URL("../migrations/0001_init.sql", import.meta.url), "utf8");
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

describe("Task と Run の作成 (T-03, Q-02)", () => {
  it("Run を作ると Task が in_progress になり Run は queued", async () => {
    await makeExecutor("ex-basic", { pool_id: "claude-subscription" });
    const runId = await makeRun("ex-basic");
    const run = await req(`/v1/runs/${runId}`);
    expect((run.body as { status: string }).status).toBe("queued");
    const task = await req(`/v1/tasks/${taskId}`);
    expect((task.body as { status: string }).status).toBe("in_progress");
  });
});

describe("Run の遷移表 (6.5)", () => {
  it("許される遷移と許されない遷移", async () => {
    await makeExecutor("ex-transitions", { pool_id: "claude-subscription", max_concurrency: 50 });
    const okPaths: string[][] = [
      ["starting", "running", "waiting_input", "running", "review_ready", "done"],
      ["starting", "running", "done"],
      ["running", "failed"],
      ["failed"],
      ["cancelled"],
      ["starting", "failed"],
    ];
    for (const path of okPaths) {
      const runId = await makeRun("ex-transitions");
      for (const to of path) {
        const res = await transition(runId, to);
        expect(res.status, `${path.join("->")} step ${to}`).toBe(200);
      }
    }
    const badPaths: [string[], string][] = [
      [[], "waiting_input"],
      [[], "review_ready"],
      [[], "done"],
      [["starting"], "waiting_input"],
      [["starting"], "done"],
      [["starting", "running", "done"], "running"],
      [["failed"], "queued"],
    ];
    for (const [prefix, to] of badPaths) {
      const runId = await makeRun("ex-transitions");
      for (const step of prefix) await transition(runId, step);
      const res = await transition(runId, to);
      expect(res.status).toBe(409);
      expect((res.body as { error: { code: string } }).error.code).toBe("invalid_transition");
    }
  });

  it("from が食い違えば stale_status", async () => {
    const runId = await makeRun("ex-transitions");
    const res = await transition(runId, "starting", { from: "running" });
    expect(res.status).toBe(409);
    expect((res.body as { error: { code: string } }).error.code).toBe("stale_status");
  });

  it("遷移で status イベントと started_at / ended_at が付く", async () => {
    const runId = await makeRun("ex-transitions");
    await transition(runId, "starting");
    await transition(runId, "running");
    await transition(runId, "done");
    const run = await req(`/v1/runs/${runId}`);
    expect((run.body as { started_at: string }).started_at).toBeTruthy();
    expect((run.body as { ended_at: string }).ended_at).toBeTruthy();
    const events = await req(`/v1/runs/${runId}/events`);
    const types = (events.body as { items: { type: string }[] }).items.map((e) => e.type);
    expect(types).toEqual(["status", "status", "status"]);
  });
});

describe("同時実行の上限 (6.6)", () => {
  it("executor の上限で capacity_exceeded", async () => {
    await makeExecutor("ex-cap1", { pool_id: "claude-subscription", max_concurrency: 1 });
    const r1 = await makeRun("ex-cap1");
    const r2 = await makeRun("ex-cap1");
    expect((await transition(r1, "starting")).status).toBe(200);
    const res = await transition(r2, "starting");
    expect(res.status).toBe(409);
    const body = res.body as { error: { code: string; details: { executor: { max: number } } } };
    expect(body.error.code).toBe("capacity_exceeded");
    expect(body.error.details.executor.max).toBe(1);
  });

  it("pool の上限で capacity_exceeded", async () => {
    await put("/v1/pools/small-pool", { capacity: 1 });
    await makeExecutor("ex-pool-a", { pool_id: "small-pool", max_concurrency: 5 });
    await makeExecutor("ex-pool-b", { pool_id: "small-pool", max_concurrency: 5 });
    const r1 = await makeRun("ex-pool-a");
    const r2 = await makeRun("ex-pool-b");
    expect((await transition(r1, "starting")).status).toBe(200);
    const res = await transition(r2, "starting");
    expect(res.status).toBe(409);
    expect((res.body as { error: { code: string } }).error.code).toBe("capacity_exceeded");
  });

  it("SLOT を離れれば再び入れる", async () => {
    const r1 = await makeRun("ex-cap1");
    // ex-cap1 には前のテストの r1 が starting で残っているので先に終わらせる代わりに新しい executor で確認
    await makeExecutor("ex-cap2", { pool_id: "claude-subscription", max_concurrency: 1 });
    const a = await makeRun("ex-cap2");
    const b = await makeRun("ex-cap2");
    expect((await transition(a, "starting")).status).toBe(200);
    expect((await transition(b, "starting")).status).toBe(409);
    expect((await transition(a, "running")).status).toBe(200);
    expect((await transition(a, "waiting_input")).status).toBe(200);
    expect((await transition(b, "starting")).status).toBe(200);
    expect(r1).toBeTruthy();
  });
});

describe("候補選び (6.7)", () => {
  it("requires を満たす executor だけが空き順で返る", async () => {
    await makeExecutor("ex-unity-busy", {
      pool_id: "claude-subscription",
      capabilities: ["unity:6000.0", "os:macos"],
      max_concurrency: 1,
    });
    await makeExecutor("ex-unity-free", {
      pool_id: "claude-subscription",
      capabilities: ["unity:6000.3"],
      max_concurrency: 2,
    });
    await makeExecutor("ex-no-unity", {
      pool_id: "claude-subscription",
      capabilities: ["web"],
      max_concurrency: 2,
    });
    const busyRun = await makeRun("ex-unity-busy");
    await transition(busyRun, "starting");
    const res = await req(`/v1/tasks/${taskId}/candidates`);
    const candidates = (res.body as { candidates: { executor_id: string; free: boolean }[] })
      .candidates;
    const ids = candidates.map((cand) => cand.executor_id);
    expect(ids).not.toContain("ex-no-unity");
    expect(ids[0]).toBe("ex-unity-free");
    expect(candidates.find((cand) => cand.executor_id === "ex-unity-busy")?.free).toBe(false);
    expect(candidates.find((cand) => cand.executor_id === "ex-unity-free")?.free).toBe(true);
  });
});

describe("Artifact と PR (6.8, 10節)", () => {
  it("上書きで state が変われば artifact イベントが付く", async () => {
    const runId = await makeRun("ex-unity-free");
    const first = await req(`/v1/runs/${runId}/artifacts`, {
      method: "PUT",
      body: JSON.stringify({ kind: "pr", ref: "sample-team/demo#7", state: "open" }),
    });
    expect(first.status).toBe(200);
    const second = await req(`/v1/runs/${runId}/artifacts`, {
      method: "PUT",
      body: JSON.stringify({ kind: "pr", ref: "sample-team/demo#7", state: "ci_failing" }),
    });
    expect(second.status).toBe(200);
    expect((second.body as { id: string }).id).toBe((first.body as { id: string }).id);
    const events = await req(`/v1/runs/${runId}/events`);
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
    runSeq += 1;
    expect(runSeq).toBeGreaterThan(0);
  });
});
