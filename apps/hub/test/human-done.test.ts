import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createConsoleService } from "../src/console-service.js";
import type { Env } from "../src/env.js";
import { wrapD1Database } from "./d1-limit.js";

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
const put = (path: string, body: unknown) =>
  req(path, { method: "PUT", body: JSON.stringify(body) });
const patch = (path: string, body: unknown) =>
  req(path, { method: "PATCH", body: JSON.stringify(body) });

async function statusOf(taskId: string): Promise<string> {
  const res = await req(`/v1/tasks/${taskId}`);
  expect(res.status).toBe(200);
  return (res.body as { status: string }).status;
}

async function humanTask(title: string, data: Record<string, unknown> = {}): Promise<string> {
  const res = await post("/v1/tasks", {
    title,
    data: {
      waiting_on: "human",
      summary: "実機で様子を見る",
      human_action: "実機で様子を見る",
      why_human: "実機の音は人が耳で聞くしかない",
      human_where: "browser",
      ...data,
    },
  });
  expect(res.status).toBe(201);
  return (res.body as { id: string }).id;
}

async function humanConfirmation(task_id: string): Promise<string> {
  const res = await post("/v1/events", { task_id, type: "human.done", payload: {} });
  return (res.body as { id: string }).id;
}

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { async fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "quartetto-human-done-test" },
  });
  const db = wrapD1Database(await mf.getD1Database("DB"));
  const dir = join(dirname(fileURLToPath(import.meta.url)), "../migrations");
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const sql = (await Promise.all(files.map((f) => readFile(join(dir, f), "utf8")))).join("\n");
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
  env = { DB: db, HUB_TOKEN: TOKEN };
});

afterAll(async () => {
  await mf.dispose();
});

describe("human_done (人の手の作業の完了)", () => {
  it("そのタスクの出来事 evt_… でも閉じられる", async () => {
    const taskId = await humanTask("出来事で閉じる");
    const ev = await post("/v1/events", {
      task_id: taskId,
      type: "human.done",
      payload: { note: "人が確かめた" },
    });
    expect(ev.status).toBe(201);
    const ref = (ev.body as { id: string }).id;
    expect(ref).toMatch(/^evt_[0-9]+$/);
    const res = await put("/v1/artifacts", { kind: "human_done", ref, task_id: taskId });
    expect(res.status).toBe(200);
    expect(await statusOf(taskId)).toBe("done");
  });

  it("実在しない ref・ほかのタスクの evt_…・人間でない発言は断り、done にしない", async () => {
    const taskId = await humanTask("断るもの");
    const otherId = await humanTask("ほかのタスク");
    const otherEv = await post("/v1/events", { task_id: otherId, type: "human.done", payload: {} });
    const otherRef = (otherEv.body as { id: string }).id;
    const refs = [
      "con_0000000000000000",
      "evt_999999999",
      otherRef,
      "https://example.com/done",
      "cor_0123456789abcdef",
    ];
    for (const ref of refs) {
      const res = await put("/v1/artifacts", { kind: "human_done", ref, task_id: taskId });
      expect(res.status, ref).toBe(400);
      expect(await statusOf(taskId)).not.toBe("done");
    }
  });

  it("人の手の作業でないタスクは human_done では done にならない", async () => {
    const res = await post("/v1/tasks", { title: "ふつうのタスク" });
    const taskId = (res.body as { id: string }).id;
    const con = await humanConfirmation(taskId);
    const putRes = await put("/v1/artifacts", { kind: "human_done", ref: con, task_id: taskId });
    expect(putRes.status).toBe(400);
    expect(await statusOf(taskId)).toBe("open");
  });

  it("why_human だけの古いタスクが条件待ちでも、human_done が付けば done になる", async () => {
    const taskId = await humanTask("条件待ちの古いタスク");
    // human_action を落とし、条件待ちに移す (waiting_on は human だったことがある)
    const patched = await patch(`/v1/tasks/${taskId}`, {
      data: {
        waiting_on: "condition",
        condition: "実機が手元に戻る",
        why_human: "実機の音は人が耳で聞くしかない",
        summary: "実機で様子を見る",
      },
    });
    expect(patched.status).toBe(200);
    expect(await statusOf(taskId)).not.toBe("done");
    const con = await humanConfirmation(taskId);
    const res = await put("/v1/artifacts", { kind: "human_done", ref: con, task_id: taskId });
    expect(res.status).toBe(200);
    expect(await statusOf(taskId)).toBe("done");
  });

  it("最新版の人手の作業だけを一度だけ完了し、同じタスクの出来事を残す", async () => {
    const service = createConsoleService(env.DB);
    const id = await humanTask("確認した作業");
    const version = await env.DB.prepare("SELECT updated_at FROM tasks WHERE id=?")
      .bind(id)
      .first<string>("updated_at");
    if (!version) throw new Error("missing version");
    await expect(service.completeHumanTask(id, "stale")).rejects.toMatchObject({
      code: "stale_base",
    });
    const results = await Promise.allSettled([
      service.completeHumanTask(id, version),
      service.completeHumanTask(id, version),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await statusOf(id)).toBe("done");
    const { results: artifacts } = await env.DB.prepare(
      "SELECT a.ref FROM artifacts a JOIN events e ON a.ref='evt_'||e.seq AND e.task_id=a.task_id WHERE a.task_id=? AND a.kind='human_done' AND e.type='task.human_answered'",
    )
      .bind(id)
      .all();
    expect(artifacts).toHaveLength(1);
  });

  it("通常のタスクの確認は拒否し、履歴や成果物を作らない", async () => {
    const service = createConsoleService(env.DB);
    const { body } = await post("/v1/tasks", { title: "自動処理" });
    const { id, updated_at } = body as { id: string; updated_at: string };
    await expect(service.completeHumanTask(id, updated_at)).rejects.toMatchObject({
      code: "stale_base",
    });
    expect(await statusOf(id)).toBe("open");
    expect(
      await env.DB.prepare("SELECT 1 FROM artifacts WHERE task_id=?").bind(id).first(),
    ).toBeNull();
  });
});
