import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createConsoleService } from "../src/console-service.js";
import type { Env } from "../src/env.js";
import { applyMigrations } from "./read-cost.js";

// 「あなた待ち」に出る行 (判断のカード・human_done) が変わったら ConsoleInbox へ知らせる。
// タスクの状態が変わらない変更でも、開いたままの Console が読み直せるようにする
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
const put = (path: string, body: unknown) =>
  req(path, { method: "PUT", body: JSON.stringify(body) });
const patch = (path: string, body: unknown) =>
  req(path, { method: "PATCH", body: JSON.stringify(body) });

const humanData = {
  waiting_on: "human",
  summary: "実機で確認してください",
  human_action: "実機で音を聞く",
  why_human: "人の耳でしか分からない",
  human_where: "browser",
};

async function humanTask(title: string): Promise<string> {
  const res = await post("/v1/tasks", { title, data: humanData });
  expect(res.status).toBe(201);
  expect(res.body.status).toBe("waiting");
  return res.body.id;
}

async function addCard(ref: string): Promise<string> {
  const res = await post("/v1/agenda", {
    kind: "question_to_human",
    content: "どちらにしますか",
    options: ["A", "B"],
    ref,
  });
  expect(res.status).toBe(201);
  return res.body.id;
}

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "waiting-notify-test" },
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

describe("判断のカードと ConsoleInbox への知らせ", () => {
  it("カードを足す・答える・取り消すと、タスクの状態が変わらなくても知らせが各1回出る", async () => {
    // すでに人の手の作業で待ちのタスク。カードの出し入れでは状態は waiting のまま
    const taskId = await humanTask("カードの知らせ");

    inbox.notifyCount = 0;
    const cardA = await addCard(taskId);
    expect(inbox.notifyCount).toBe(1);

    inbox.notifyCount = 0;
    const answered = await patch(`/v1/agenda/${cardA}`, { status: "done" });
    expect(answered.status).toBe(200);
    expect(inbox.notifyCount).toBe(1);

    const cardB = await addCard(taskId);
    inbox.notifyCount = 0;
    const dropped = await patch(`/v1/agenda/${cardB}`, { status: "dropped" });
    expect(dropped.status).toBe(200);
    expect(inbox.notifyCount).toBe(1);
  });

  it("タスクの状態が変わるカードの作成・答えでも知らせは1回だけ出る", async () => {
    const created = await post("/v1/tasks", { title: "通常のタスク" });
    expect(created.status).toBe(201);

    inbox.notifyCount = 0;
    const card = await addCard(created.body.id);
    expect(inbox.notifyCount).toBe(1);

    inbox.notifyCount = 0;
    const answered = await patch(`/v1/agenda/${card}`, { status: "done" });
    expect(answered.status).toBe(200);
    expect(inbox.notifyCount).toBe(1);
  });

  it("Console で答える・答えを取り消すと知らせが各1回出る", async () => {
    const taskId = await humanTask("Console の答え");
    const card = await addCard(taskId);
    let notified = 0;
    const svc = createConsoleService(env.DB, {
      notifyInbox: async () => {
        notified += 1;
      },
    });

    const version = async () =>
      (await env.DB.prepare("SELECT updated_at FROM agenda WHERE id=?")
        .bind(card)
        .first<string>("updated_at")) ?? "";
    await svc.answerQuestion(card, await version(), "A");
    expect(notified).toBe(1);

    notified = 0;
    expect(await svc.answerQuestion(card, await version(), null)).toEqual({ ok: true });
    expect(notified).toBe(1);
  });

  it("human_done の登録は、タスクの状態が変わらなくても知らせが1回出る", async () => {
    const taskId = await humanTask("済みの知らせ");
    const { body: msg } = await post("/v1/events", {
      task_id: taskId,
      type: "human.done",
      payload: {},
    });

    inbox.notifyCount = 0;
    const first = await put("/v1/artifacts", {
      kind: "human_done",
      ref: msg.id,
      task_id: taskId,
    });
    expect(first.status).toBe(200);
    expect(inbox.notifyCount).toBe(1);

    // 同じ記録の登録し直し。状態は done のままだが、行は書き直される
    inbox.notifyCount = 0;
    const again = await put("/v1/artifacts", {
      kind: "human_done",
      ref: msg.id,
      task_id: taskId,
    });
    expect(again.status).toBe(200);
    expect(inbox.notifyCount).toBe(1);
  });
});
