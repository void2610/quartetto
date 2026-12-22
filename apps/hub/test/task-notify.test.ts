import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { applyMigrations } from "./read-cost.js";

// タスクの行が変わったら ConsoleInbox へ知らせる。開いたままの Console が
// 読み直して「あなた待ち」をすぐ出すため。作成・更新と状態の再計算が重なっても知らせは1回
const TOKEN = "test-token";
let mf: Miniflare;
let env: Env;
const app = createApp();

/** ConsoleInbox の代役。notify の fetch が来た回数だけ数える */
const inbox = {
  notifyCount: 0,
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/notify") && request.method === "POST") {
      inbox.notifyCount += 1;
      return Response.json({ ok: true, woke: 0 });
    }
    return new Response("not found", { status: 404 });
  },
};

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
const patch = (path: string, body: unknown) =>
  req(path, { method: "PATCH", body: JSON.stringify(body) });

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "task-notify-test" },
  });
  const db = await mf.getD1Database("DB");
  await applyMigrations(db);
  env = {
    DB: db,
    HUB_TOKEN: TOKEN,
    CONSOLE_INBOX: { getByName: () => inbox } as unknown as DurableObjectNamespace,
  } as Env;
});

afterAll(async () => {
  await mf.dispose();
});

describe("タスクの書き込みと ConsoleInbox への知らせ", () => {
  it("作成・更新で行が変われば知らせが1回出る", async () => {
    inbox.notifyCount = 0;
    const created = await post("/v1/tasks", { title: "知らせる通常タスク" });
    expect(created.status).toBe(201);
    expect(inbox.notifyCount).toBe(1);
    inbox.notifyCount = 0;
    const res = await patch(`/v1/tasks/${created.body.id}`, { title: "題名を変えた" });
    expect(res.status).toBe(200);
    expect(inbox.notifyCount).toBe(1);
  });

  it("断られた作成では知らせを出さない", async () => {
    inbox.notifyCount = 0;
    const res = await post("/v1/tasks", { title: "状態を直に決める", status: "done" });
    expect(res.status).toBe(400);
    expect(inbox.notifyCount).toBe(0);
  });
});
