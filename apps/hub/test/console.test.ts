import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createConsoleService } from "../src/console-service.js";
import type { Env } from "../src/env.js";

const TOKEN = "test-token";
let mf: Miniflare;
let env: Env;
const app = createApp();

async function req(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: unknown }> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${TOKEN}`);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const res = await app.request(path, { ...init, headers }, env);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", body: JSON.stringify(body) });

async function applyMigrations(db: D1Database): Promise<void> {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "../migrations");
  const sql = [
    await readFile(join(dir, "0001_init.sql"), "utf8"),
    await readFile(join(dir, "0002_github_webhook.sql"), "utf8"),
    await readFile(join(dir, "0003_console.sql"), "utf8"),
  ].join("\n");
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
}

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "quartetto-console-test" },
  });
  const db = await mf.getD1Database("DB");
  await applyMigrations(db);
  env = { DB: db, HUB_TOKEN: TOKEN };
});

afterAll(async () => {
  await mf.dispose();
});

describe("マイグレーション 0003 (CN-07)", () => {
  it("agenda に options 列があり、console_messages がある", async () => {
    const cols = await env.DB.prepare("PRAGMA table_info(agenda)").all<{ name: string }>();
    expect(cols.results.map((c) => c.name)).toContain("options");
    const tables = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'console_messages'",
    ).all();
    expect(tables.results).toHaveLength(1);
  });
});

describe("agenda の options (CN-07)", () => {
  it("POST /v1/agenda で options を保存し、GET で配列で返る", async () => {
    const created = await post("/v1/agenda", {
      kind: "question_to_human",
      content: "どちらにしますか",
      options: ["A案", "B案"],
    });
    expect(created.status).toBe(201);
    expect((created.body as { options: string[] }).options).toEqual(["A案", "B案"]);
    const list = await req("/v1/agenda?status=open");
    const items = (list.body as { items: { options: string[] }[] }).items;
    expect(items.some((i) => JSON.stringify(i.options) === JSON.stringify(["A案", "B案"]))).toBe(
      true,
    );
  });
  it("options が無い agenda は空配列で返る", async () => {
    const created = await post("/v1/agenda", { kind: "followup", content: "あとで" });
    expect((created.body as { options: string[] }).options).toEqual([]);
  });
});

describe("Console RPC の読み書き (CN-05, CN-06)", () => {
  it("postMessage で伝言を足し、snapshot に summary / agenda / tasks が入る", async () => {
    const svc = createConsoleService(env.DB);
    const task = await post("/v1/tasks", {
      project_id: null,
      title: "Console確認用",
      status: "waiting",
      data: { waiting_on: "human" },
    });
    expect(task.status).toBe(201);
    const msg = await svc.postMessage({ action: "note", text: "様子を見ています" });
    expect(msg.id).toMatch(/^con_[0-9a-f]{16}$/);
    expect(msg.picked_at).toBeNull();
    const snap = await svc.snapshot();
    expect(snap.tasks.some((t) => t.title === "Console確認用")).toBe(true);
    expect(snap.agenda.some((a) => a.kind === "question_to_human" && a.options.length === 2)).toBe(
      true,
    );
    expect(snap.summary.tasks_by_status.waiting).toBeGreaterThanOrEqual(1);
    expect(Array.isArray(snap.events)).toBe(true);
    expect(Array.isArray(snap.leases)).toBe(true);
    expect(Array.isArray(snap.prs)).toBe(true);
  });
  it("不正な伝言は validation_failed (zod) で弾く", async () => {
    const svc = createConsoleService(env.DB);
    await expect(svc.postMessage({ action: "note" } as never)).rejects.toBeTruthy();
    await expect(svc.postMessage({ action: "explode", ref: "x" } as never)).rejects.toBeTruthy();
  });
});

describe("Conductor 用の伝言 API と pick (CN-07, CN-08)", () => {
  it("pending 一覧に出て、pick は1回だけ効き、2回目は 409", async () => {
    const svc = createConsoleService(env.DB);
    const msg = await svc.postMessage({ action: "go", ref: "tsk_0123456789abcdef" });
    const pending = await req("/v1/console/messages?pending=1");
    const items = (pending.body as { items: { id: string }[] }).items;
    expect(items.map((i) => i.id)).toContain(msg.id);

    const first = await post(`/v1/console/messages/${msg.id}/pick`, {});
    expect(first.status).toBe(200);
    expect((first.body as { picked_at: string | null }).picked_at).not.toBeNull();

    const second = await post(`/v1/console/messages/${msg.id}/pick`, {});
    expect(second.status).toBe(409);
    expect((second.body as { error: { code: string } }).error.code).toBe("already_exists");

    const after = await req("/v1/console/messages?pending=1");
    expect((after.body as { items: { id: string }[] }).items.map((i) => i.id)).not.toContain(
      msg.id,
    );
  });
  it("無い伝言の pick は 404", async () => {
    const res = await post("/v1/console/messages/con_0000000000000000/pick", {});
    expect(res.status).toBe(404);
  });
  it("認証が無ければ 401", async () => {
    const res = await app.request("/v1/console/messages?pending=1", {}, env);
    expect(res.status).toBe(401);
  });
});
