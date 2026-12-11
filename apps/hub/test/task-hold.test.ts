import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { applyMigrations } from "./read-cost.js";

// 人間がタスクを止めたら、そのタスクの後でやること (followup) を閉じる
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
const patch = (path: string, body: unknown) =>
  req(path, { method: "PATCH", body: JSON.stringify(body) });

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "task-hold-test" },
  });
  const db = await mf.getD1Database("DB");
  await applyMigrations(db);
  env = { DB: db, HUB_TOKEN: TOKEN } as Env;
});

afterAll(async () => {
  await mf.dispose();
});

async function makeTask(): Promise<string> {
  const res = await post("/v1/tasks", { title: "Worker を付け直す" });
  expect(res.status).toBe(201);
  return res.body.id;
}

async function makeAgenda(ref: string, kind = "followup"): Promise<string> {
  const res = await post("/v1/agenda", {
    kind,
    content: "使用量が戻ったら付け直す",
    ref,
    due_at: "2026-12-08T22:10:00.000Z",
  });
  expect(res.status).toBe(201);
  return res.body.id;
}

const agendaStatus = async (id: string): Promise<string> => {
  const res = await req("/v1/agenda?status=open");
  return res.body.items.some((a: { id: string }) => a.id === id) ? "open" : "closed";
};

describe("タスクを止めたときの控え", () => {
  it("hold にすると、そのタスクを指す open の followup を閉じ、出来事に残す", async () => {
    const id = await makeTask();
    const followup = await makeAgenda(id);
    const res = await patch(`/v1/tasks/${id}`, {
      data: { waiting_on: "hold", hold_reason: "人間が付け直しを止めた" },
    });
    expect(res.status).toBe(200);
    expect(await agendaStatus(followup)).toBe("closed");
    const task = await req(`/v1/tasks/${id}`);
    const ev = task.body.recent_events.find(
      (e: { type: string }) => e.type === "agenda.dropped_by_hold",
    );
    expect(ev.payload.agenda_ids).toEqual([followup]);
  });

  it("followup 以外の控えと、ほかのタスクの followup は残す", async () => {
    const id = await makeTask();
    const other = await makeTask();
    const otherFollowup = await makeAgenda(other);
    const rule = await makeAgenda(id, "rule_candidate");
    await patch(`/v1/tasks/${id}`, { data: { waiting_on: "hold", hold_reason: "止めた" } });
    expect(await agendaStatus(otherFollowup)).toBe("open");
    expect(await agendaStatus(rule)).toBe("open");
  });

  it("すでに hold のタスクを更新しても、後から足した followup は閉じない", async () => {
    const id = await makeTask();
    await patch(`/v1/tasks/${id}`, { data: { waiting_on: "hold", hold_reason: "止めた" } });
    const later = await makeAgenda(id);
    await patch(`/v1/tasks/${id}`, { data: { waiting_on: "hold", hold_reason: "まだ止めている" } });
    expect(await agendaStatus(later)).toBe("open");
  });
});

describe("先のタスクを待つ印", () => {
  it("条件待ちでないタスクに after_task を付けると断る", async () => {
    const res = await post("/v1/tasks", {
      title: "マップを直す",
      data: { after_task: "tsk_0000000000000001" },
    });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toContain("data.after_task");
  });

  it("条件待ちなら after_task を付けられ、後から印を外さずに waiting_on だけ消すと断る", async () => {
    const id = await makeTask();
    const set = await patch(`/v1/tasks/${id}`, {
      data: {
        waiting_on: "condition",
        condition: "発砲まわりが済むこと",
        after_task: "tsk_0000000000000001",
      },
    });
    expect(set.status).toBe(200);
    const drop = await patch(`/v1/tasks/${id}`, {
      data: { after_task: "tsk_0000000000000001" },
    });
    expect(drop.status).toBe(400);
  });

  it("待ちの印を変えない書き込みは、前からの after_task をそのまま通す", async () => {
    const id = await makeTask();
    await env.DB.prepare("UPDATE tasks SET data = ? WHERE id = ?")
      .bind(JSON.stringify({ after_task: "tsk_0000000000000001" }), id)
      .run();
    const res = await patch(`/v1/tasks/${id}`, {
      data: { after_task: "tsk_0000000000000001", executor_hint: "muse" },
    });
    expect(res.status).toBe(200);
  });
});
