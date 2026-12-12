import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { projectBody } from "./fixtures.js";
import { applyMigrations } from "./read-cost.js";

// 人間の言った症状 (docs/design/task-state.md の受け取りの関門)
const TOKEN = "test-token";
let mf: Miniflare;
let env: Env;
const app = createApp();

// biome-ignore lint/suspicious/noExplicitAny: 応答の形をテストごとに読むため
type Body = any;

async function req(path: string, init: RequestInit = {}): Promise<{ status: number; body: Body }> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${TOKEN}`);
  if (init.body) headers.set("Content-Type", "application/json");
  const res = await app.request(path, { ...init, headers }, env);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", body: JSON.stringify(body) });

const HUMAN_MSG = "con_00000000000000a1";
const EMPTY_MSG = "con_00000000000000a2";
const SAID = "ADSして傾いたときにスコープの筒の内側から背景部分が見えている部分がある。";

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "task-symptoms-test" },
  });
  const db = await mf.getD1Database("DB");
  await applyMigrations(db);
  await db.batch([
    db
      .prepare(
        "INSERT INTO console_messages (id, action, ref, text, created_at, source) VALUES (?, 'note', NULL, ?, ?, 'console')",
      )
      .bind(HUMAN_MSG, SAID, "2026-12-09T10:00:00.000Z"),
    db
      .prepare(
        "INSERT INTO console_messages (id, action, ref, text, created_at, source) VALUES (?, 'go', 'tsk_x', NULL, ?, 'console')",
      )
      .bind(EMPTY_MSG, "2026-12-09T10:05:00.000Z"),
  ]);
  env = { DB: db, HUB_TOKEN: TOKEN } as Env;
});

afterAll(async () => {
  await mf.dispose();
});

async function makeTask(): Promise<string> {
  const res = await post("/v1/tasks", { title: "スコープの直し" });
  expect(res.status).toBe(201);
  return res.body.id;
}

describe("タスクの症状", () => {
  it("Console の発言 id を渡すと、原文と言われた時刻を写し、GET /v1/tasks/:id に出す", async () => {
    const id = await makeTask();
    const res = await post(`/v1/tasks/${id}/symptoms`, {
      message_id: HUMAN_MSG,
      scene: "ADS の傾け",
    });
    expect(res.status).toBe(201);
    expect(res.body.id).toMatch(/^sym_[0-9a-f]{16}$/);
    expect(res.body.words).toBe(SAID);
    expect(res.body.said_at).toBe("2026-12-09T10:00:00.000Z");
    const task = await req(`/v1/tasks/${id}`);
    expect(task.body.symptoms.map((s: { words: string }) => s.words)).toEqual([SAID]);
    expect(
      task.body.recent_events.some((e: { type: string }) => e.type === "task.symptom_added"),
    ).toBe(true);
  });

  it("同じ発言を二度写しても 1 件のまま", async () => {
    const id = await makeTask();
    await post(`/v1/tasks/${id}/symptoms`, { message_id: HUMAN_MSG });
    const again = await post(`/v1/tasks/${id}/symptoms`, { message_id: HUMAN_MSG });
    expect(again.status).toBe(200);
    const task = await req(`/v1/tasks/${id}`);
    expect(task.body.symptoms).toHaveLength(1);
  });

  it("Console 以外の出どころは words と source を渡し、words だけや両方は断る", async () => {
    const id = await makeTask();
    const ok = await post(`/v1/tasks/${id}/symptoms`, {
      words: "レンズの向こうが見える",
      source: "https://muse.ai/thread/x",
    });
    expect(ok.status).toBe(201);
    expect(ok.body.source).toBe("https://muse.ai/thread/x");
    expect((await post(`/v1/tasks/${id}/symptoms`, { words: "出どころなし" })).status).toBe(400);
    expect(
      (await post(`/v1/tasks/${id}/symptoms`, { message_id: HUMAN_MSG, words: "x", source: "y" }))
        .status,
    ).toBe(400);
  });

  it("文の無い発言と、無い発言は断る", async () => {
    const id = await makeTask();
    expect((await post(`/v1/tasks/${id}/symptoms`, { message_id: EMPTY_MSG })).status).toBe(400);
    expect(
      (await post(`/v1/tasks/${id}/symptoms`, { message_id: "con_00000000000000ff" })).status,
    ).toBe(404);
  });

  it("取り下げた症状は一覧から外れ、理由が経過に残る", async () => {
    const id = await makeTask();
    const sym = await post(`/v1/tasks/${id}/symptoms`, { message_id: HUMAN_MSG });
    const dropped = await post(`/v1/tasks/${id}/symptoms/${sym.body.id}/drop`, {
      reason: "写し違い",
    });
    expect(dropped.status).toBe(200);
    expect(dropped.body.drop_reason).toBe("写し違い");
    const task = await req(`/v1/tasks/${id}`);
    expect(task.body.symptoms).toEqual([]);
    const ev = task.body.recent_events.find(
      (e: { type: string }) => e.type === "task.symptom_dropped",
    );
    expect(ev.payload.reason).toBe("写し違い");
  });
});

describe("受け取り", () => {
  const check = (symptom_id: string, verdict: "fixed" | "remains") => ({
    symptom_id,
    verdict,
    images: ["/tmp/qt-scope/fix/grid_lean.png"],
    frames: "傾け f56・f72・f96・f108",
  });

  it("開いた症状のどれかに判定が無ければ、その症状の原文を挙げて断る", async () => {
    const id = await makeTask();
    const a = await post(`/v1/tasks/${id}/symptoms`, { message_id: HUMAN_MSG });
    await post(`/v1/tasks/${id}/symptoms`, { words: "走りで黒い部品が浮く", source: "x" });
    const res = await post(`/v1/tasks/${id}/acceptances`, { checks: [check(a.body.id, "fixed")] });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toContain("走りで黒い部品が浮く");
    expect(res.body.error.details.missing.map((m: { words: string }) => m.words)).toEqual([
      "走りで黒い部品が浮く",
    ]);
  });

  it("このタスクの開いた症状でない id は断る", async () => {
    const id = await makeTask();
    const res = await post(`/v1/tasks/${id}/acceptances`, {
      checks: [check("sym_00000000000000ff", "fixed")],
    });
    expect(res.status).toBe(400);
  });

  it("1 件でも残れば受け取らず、残る症状の原文を返して経過に残す", async () => {
    const id = await makeTask();
    const a = await post(`/v1/tasks/${id}/symptoms`, { message_id: HUMAN_MSG });
    const res = await post(`/v1/tasks/${id}/acceptances`, {
      checks: [check(a.body.id, "remains")],
    });
    expect(res.status).toBe(201);
    expect(res.body.accepted).toBe(false);
    expect(res.body.remaining).toEqual([{ id: a.body.id, words: SAID, scene: null }]);
    const task = await req(`/v1/tasks/${id}`);
    expect(
      task.body.recent_events.some((e: { type: string }) => e.type === "task.acceptance_failed"),
    ).toBe(true);
  });

  it("全件直っていれば task.accepted を残す", async () => {
    const id = await makeTask();
    const a = await post(`/v1/tasks/${id}/symptoms`, { message_id: HUMAN_MSG });
    const res = await post(`/v1/tasks/${id}/acceptances`, { checks: [check(a.body.id, "fixed")] });
    expect(res.body.accepted).toBe(true);
    const task = await req(`/v1/tasks/${id}`);
    const ev = task.body.recent_events.find((e: { type: string }) => e.type === "task.accepted");
    expect(ev.payload.checks[0].frames).toBe("傾け f56・f72・f96・f108");
  });
});

describe("受け取り待ちの状態", () => {
  it("Worker の済みの報告の後も、受け取るまで進行中に留め、受け取ると完了にする", async () => {
    const id = await makeTask();
    const sym = await post(`/v1/tasks/${id}/symptoms`, { message_id: HUMAN_MSG });
    const put = (path: string, body: unknown) =>
      req(path, { method: "PUT", body: JSON.stringify(body) });
    expect((await put("/v1/projects/scope", projectBody("Scope", null))).status).toBe(200);
    expect(
      (
        await put("/v1/agents/muse-host", {
          kind: "muse",
          name: "muse-host",
          pool_id: null,
          needs: ["reach:ssh"],
          abilities: ["coding"],
          max_concurrency: null,
          config: { control_host: "mac-a" },
          enabled: true,
          sort_order: 10,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await put("/v1/hosts/mac-a", {
          name: "mac-a",
          start: "relay",
          max_concurrency: null,
          one_lease_per_project: false,
          access_policy: null,
          config: { ssh_host: "mac-a", platform: "darwin", repo_root: "~/src" },
          enabled: true,
          sort_order: 10,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await put("/v1/agents/muse-host", {
          kind: "muse",
          name: "muse-host",
          pool_id: null,
          needs: ["reach:ssh"],
          abilities: ["coding"],
          max_concurrency: null,
          config: { control_host: "mac-a" },
          enabled: true,
          sort_order: 10,
        })
      ).status,
    ).toBe(200);
    await req(`/v1/tasks/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ project_id: "scope" }),
    });
    const lease = await post("/v1/leases", {
      agent_id: "muse-host",
      project_id: "scope",
      task_id: id,
    });
    expect(lease.status).toBe(201);
    await put("/v1/artifacts", { kind: "url", ref: "https://example.com/commit/1", task_id: id });
    const report = await post("/v1/events", {
      type: "worker.status",
      task_id: id,
      lease_id: lease.body.id,
      payload: { state: "finished", report_status: "done" },
    });
    expect(report.status).toBe(201);
    expect((await req(`/v1/tasks/${id}`)).body.status).toBe("in_progress");
    const check = (verdict: "fixed" | "remains") => ({
      checks: [{ symptom_id: sym.body.id, verdict, images: ["/tmp/a.png"], frames: "傾け f56" }],
    });
    const failed = await post(`/v1/tasks/${id}/acceptances`, check("remains"));
    expect(failed.body.task.status).toBe("in_progress");
    const ok = await post(`/v1/tasks/${id}/acceptances`, check("fixed"));
    expect(ok.body.task.status).toBe("done");
  });
});
