import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createConsoleService } from "../src/console-service.js";
import type { Env } from "../src/env.js";
import { wrapD1Database } from "./d1-limit.js";
import { PROJECT_CONFIG, projectBody } from "./fixtures.js";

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
let requestMessage = "";

async function makeAgent(id: string, opts: Record<string, unknown> = {}): Promise<void> {
  const { kind, ...rest } = opts;
  void kind;
  // 配り先はエージェントと台の計算で決まるので、同じ id のエージェントと専用の台も作る
  const config = (rest.config ?? {}) as Record<string, unknown>;
  const host = await put(`/v1/hosts/${id}-host`, {
    name: `${id}-host`,
    start: "relay",
    max_concurrency: null,
    one_lease_per_project: config.one_lease_per_project === true,
    access_policy: null,
    config: { ssh_host: `${id}-host`, platform: "darwin", repo_root: "~/src" },
    enabled: true,
    sort_order: 10,
  });
  expect(host.status).toBe(200);
  await env.DB.prepare("UPDATE hosts SET labels = ? WHERE id = ?")
    .bind(JSON.stringify([`tool:${id}`]), `${id}-host`)
    .run();
  const agent = await put(`/v1/agents/${id}`, {
    kind: "claude",
    name: id,
    pool_id: (rest.pool_id as string | null | undefined) ?? null,
    needs: [`tool:${id}`],
    abilities: (rest.capabilities as string[] | undefined) ?? [],
    max_concurrency: (rest.max_concurrency as number | null | undefined) ?? null,
    config: {},
    enabled: rest.enabled !== false,
    sort_order: (rest.sort_order as number | undefined) ?? 100,
  });
  expect(agent.status).toBe(200);
}

async function makeHost(
  id: string,
  config: Record<string, unknown>,
  enabled = true,
): Promise<void> {
  const res = await put(`/v1/hosts/${id}`, {
    name: id,
    start: "relay",
    max_concurrency: 2,
    one_lease_per_project: true,
    access_policy: null,
    config: { ssh_host: id, platform: "darwin", repo_root: "~/src", ...config },
    enabled,
    sort_order: 10,
  });
  expect(res.status).toBe(200);
}

async function makeProject(id: string, opts: Record<string, unknown> = {}): Promise<void> {
  const { repo, config, ...rest } = opts;
  const res = await put(
    `/v1/projects/${id}`,
    projectBody(id, typeof repo === "string" ? repo : null, {
      ...rest,
      config: { ...PROJECT_CONFIG, ...(config as Record<string, unknown> | undefined) },
    }),
  );
  expect(res.status).toBe(200);
}

async function makeTask(opts: Record<string, unknown> = {}): Promise<string> {
  const res = await post("/v1/tasks", { title: "テストタスク", ...opts });
  expect(res.status).toBe(201);
  return (res.body as { id: string }).id;
}

async function workerTask(title: string) {
  return makeTask({ project_id: "demo", title, data: { human_message_id: requestMessage } });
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
  const db = wrapD1Database(await mf.getD1Database("DB"));
  const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../migrations");
  // 本番と同じく、すべてのマイグレーションを番号の順に当てる
  const files = (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
  const sql = (await Promise.all(files.map((f) => readFile(join(migrationsDir, f), "utf8")))).join(
    "\n",
  );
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
  };
  await put("/v1/projects/demo", projectBody("Demo", "sample-team/demo"));
  await put("/v1/pools/claude-subscription", {
    capacity: 10,
    paused_until: null,
    description: "subscription",
  });
  const asked = await post("/v1/console/messages", {
    source: "chat",
    text: "テストをお願いします",
  });
  requestMessage = (asked.body as { id: string }).id;
  await post(`/v1/console/messages/${requestMessage}/delivered`, {});
  const task = await post("/v1/tasks", {
    project_id: "demo",
    data: { human_message_id: requestMessage },
    title: "最初のタスク",
    requires: ["unity"],
  });
  expect(task.status).toBe(201);
  taskId = (task.body as { id: string }).id;
});

afterAll(async () => {
  await mf.dispose();
});

const working = async (task: string, lease: string) => {
  const res = await post("/v1/events", {
    type: "worker.status",
    task_id: task,
    lease_id: lease,
    payload: { state: "working" },
  });
  expect(res.status).toBe(201);
};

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
  it("プロジェクトなしでも作れ、作ったときは未着手。状態を直接決めて作ることはできない", async () => {
    await makeProject("demo");
    taskId = await workerTask("テストタスク");
    const res = await post("/v1/tasks", { title: "未着手" });
    expect(res.status).toBe(201);
    expect((res.body as { status: string }).status).toBe("open");
    // 状態は出来事から Hub が決めるので、作るときに別の状態は付けられない
    expect((await post("/v1/tasks", { title: "x", status: "in_progress" })).status).toBe(400);
    expect((await post("/v1/tasks", { title: "x", status: "Invalid Label" })).status).toBe(400);
  });
});

describe("判断待ちの要約 (CN-21, FIX-50)", () => {
  it("waiting_on human で summary が無い・空・100 字超の作成を 400 で拒む", async () => {
    const base = { title: "判断待ち" };
    expect((await post("/v1/tasks", { ...base, data: { waiting_on: "human" } })).status).toBe(400);
    expect(
      (await post("/v1/tasks", { ...base, data: { waiting_on: "human", summary: "" } })).status,
    ).toBe(400);
    expect(
      (
        await post("/v1/tasks", {
          ...base,
          data: { waiting_on: "human", summary: "あ".repeat(101) },
        })
      ).status,
    ).toBe(400);
    const ok = await post("/v1/tasks", {
      ...base,
      data: {
        waiting_on: "human",
        summary: "進めてよいか決めてください",
        human_action: "実機で音を聞く",
        why_human: "実機の音は人が耳で聞くしかない",
        human_where: "browser",
      },
    });
    expect(ok.status).toBe(201);
  });
  it("ほかのタスクは summary 無しで通る", async () => {
    expect((await post("/v1/tasks", { title: "通常" })).status).toBe(201);
    expect(
      (await post("/v1/tasks", { title: "通常2", data: { waiting_on: "worker" } })).status,
    ).toBe(201);
  });
  it("PATCH で waiting_on を human にするとき summary が無ければ拒み、更新後の data で判定する", async () => {
    const id = await makeTask({ title: "patch対象" });
    expect((await patch(`/v1/tasks/${id}`, { data: { waiting_on: "human" } })).status).toBe(400);
    const ok = await patch(`/v1/tasks/${id}`, {
      data: {
        waiting_on: "human",
        summary: "要約あり",
        human_action: "実機で音を聞く",
        why_human: "実機の音は人が耳で聞くしかない",
        human_where: "browser",
      },
    });
    expect(ok.status).toBe(200);
    // data を付けない部分更新は、更新後の data (summary あり) で判定するので通る
    expect((await patch(`/v1/tasks/${id}`, { title: "patch対象2" })).status).toBe(200);
    // summary を消す更新は拒む
    expect((await patch(`/v1/tasks/${id}`, { data: { waiting_on: "human" } })).status).toBe(400);
  });
  it("開いた PR のあるタスクは、PR の扱い (pr_action) を決めないと取り消せない", async () => {
    const id = await makeTask({ title: "PR の残る取り消し" });
    await put("/v1/artifacts", { kind: "pr", ref: "sample-team/x#1", task_id: id, state: "open" });
    await put("/v1/artifacts", {
      kind: "pr",
      ref: "sample-team/x#2",
      task_id: id,
      state: "merged",
    });
    const refused = await patch(`/v1/tasks/${id}`, { status: "cancelled" });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain("sample-team/x#1");
    expect(JSON.stringify(refused.body)).not.toContain("sample-team/x#2");
    const ok = await patch(`/v1/tasks/${id}`, {
      status: "cancelled",
      pr_action: { action: "close", reason: "人間が取り消した作業の PR" },
    });
    expect((ok.body as { status: string }).status).toBe("cancelled");
    const detail = (await req(`/v1/tasks/${id}`)).body as {
      recent_events: { type: string; payload: Record<string, unknown> }[];
    };
    const ev = detail.recent_events.find((e) => e.type === "task.cancelled");
    expect(ev?.payload).toMatchObject({
      open_prs: ["sample-team/x#1"],
      pr_action: { action: "close" },
    });
  });
  it("状態は直接変えられず、取り消しと開き直しだけが出来事になって状態が移る", async () => {
    const id = await makeTask({ title: "状態の変化" });
    expect((await patch(`/v1/tasks/${id}`, { status: "review" })).status).toBe(400);
    expect((await patch(`/v1/tasks/${id}`, { status: "done" })).status).toBe(400);
    const cancelled = await patch(`/v1/tasks/${id}`, { status: "cancelled" });
    expect((cancelled.body as { status: string }).status).toBe("cancelled");
    // 同じ状態を送るだけの更新 (notes の直しなど) は通る
    expect((await patch(`/v1/tasks/${id}`, { status: "cancelled", notes: "x" })).status).toBe(200);
    const reopened = await patch(`/v1/tasks/${id}`, { status: "open" });
    expect((reopened.body as { status: string }).status).toBe("open");
    const detail = await req(`/v1/tasks/${id}`);
    const body = detail.body as { recent_events: { type: string; payload: unknown }[] };
    const changes = body.recent_events.filter((e) => e.type === "task.status");
    // 新しい順: 開き直し → 取り消し
    expect(changes.map((e) => e.payload)).toEqual([
      { from: "cancelled", to: "open" },
      { from: "open", to: "cancelled" },
    ]);
  });

  it("Worker が済みで外れたら、開いた PR があればレビュー、無ければ完了。済まずに外れたら中断", async () => {
    await makeAgent("ex-state", { capabilities: ["coding"] });
    const withPr = await workerTask("PR あり");
    const l1 = (await makeLease({ project_id: "demo", task_id: withPr, agent_id: "ex-state" }))
      .body as { id: string };
    expect(((await req(`/v1/tasks/${withPr}`)).body as { status: string }).status).toBe(
      "in_progress",
    );
    await put("/v1/artifacts", { kind: "pr", ref: "o/r#901", state: "open", task_id: withPr });
    await post(`/v1/leases/${l1.id}/release`, { reason: "closed" });
    expect(((await req(`/v1/tasks/${withPr}`)).body as { status: string }).status).toBe("review");
    await put("/v1/artifacts", { kind: "pr", ref: "o/r#901", state: "merged" });
    expect(((await req(`/v1/tasks/${withPr}`)).body as { status: string }).status).toBe("done");

    const failed = await workerTask("起動の失敗");
    const l2 = (await makeLease({ project_id: "demo", task_id: failed, agent_id: "ex-state" }))
      .body as { id: string };
    await post(`/v1/leases/${l2.id}/release`, { reason: "start_failed: x" });
    expect(((await req(`/v1/tasks/${failed}`)).body as { status: string }).status).toBe(
      "interrupted",
    );
  });

  it("中断のタスクに待つ条件を書いたら、開き直して待つ印を効かせる", async () => {
    await makeAgent("ex-wait", { capabilities: ["coding"] });
    const task = await workerTask("後で続ける");
    const lease = (await makeLease({ project_id: "demo", task_id: task, agent_id: "ex-wait" }))
      .body as { id: string };
    await post(`/v1/leases/${lease.id}/release`, { reason: "stopped" });
    expect(((await req(`/v1/tasks/${task}`)).body as { status: string }).status).toBe(
      "interrupted",
    );
    const res = await patch(`/v1/tasks/${task}`, {
      data: { waiting_on: "condition", condition: "前の作業の後", after_task: null },
    });
    expect(res.status).toBe(200);
    expect((res.body as { status: string }).status).toBe("open");

    const other = await workerTask("メモだけ書く");
    const l2 = (await makeLease({ project_id: "demo", task_id: other, agent_id: "ex-wait" }))
      .body as { id: string };
    await post(`/v1/leases/${l2.id}/release`, { reason: "stopped" });
    const noted = await patch(`/v1/tasks/${other}`, { data: { note: "x" } });
    expect((noted.body as { status: string }).status).toBe("interrupted");
  });

  it("済んだ報告の無いまま止めて閉じた (stopped) ら、PR が無ければ中断、開いた PR があればレビュー", async () => {
    await makeAgent("ex-stop", { capabilities: ["coding"] });
    const plain = await workerTask("途中で止めた");
    const l1 = (await makeLease({ project_id: "demo", task_id: plain, agent_id: "ex-stop" }))
      .body as { id: string };
    await post(`/v1/leases/${l1.id}/release`, { reason: "stopped" });
    expect(((await req(`/v1/tasks/${plain}`)).body as { status: string }).status).toBe(
      "interrupted",
    );

    const withPr = await workerTask("PR を出して止めた");
    const l2 = (await makeLease({ project_id: "demo", task_id: withPr, agent_id: "ex-stop" }))
      .body as { id: string };
    await put("/v1/artifacts", { kind: "pr", ref: "o/r#902", state: "open", task_id: withPr });
    await post(`/v1/leases/${l2.id}/release`, { reason: "stopped" });
    expect(((await req(`/v1/tasks/${withPr}`)).body as { status: string }).status).toBe("review");
  });

  const statusOf = async (id: string) =>
    ((await req(`/v1/tasks/${id}`)).body as { status: string }).status;
  it("working の後にコミットの成果物が付いてから lease を閉じたら (stopped)、完了になる", async () => {
    await makeAgent("ex-stop-artifact", { capabilities: ["coding"] });
    const task = await workerTask("成果物を付けて閉じた");
    const lease = (
      await makeLease({ project_id: "demo", task_id: task, agent_id: "ex-stop-artifact" })
    ).body as { id: string };
    await working(task, lease.id);
    await put("/v1/artifacts", {
      kind: "commit",
      ref: "https://github.com/sample-team/quartetto/commit/638d5600000000000000000000000000000000",
      task_id: task,
    });
    expect(await statusOf(task)).toBe("in_progress");
    await post(`/v1/leases/${lease.id}/release`, { reason: "stopped" });
    expect(await statusOf(task)).toBe("done");
  });

  it("working の後に成果物が無いまま lease を閉じたら (stopped)、中断のまま", async () => {
    await makeAgent("ex-stop-no-artifact", { capabilities: ["coding"] });
    const task = await workerTask("成果物なしで閉じた");
    const lease = (
      await makeLease({ project_id: "demo", task_id: task, agent_id: "ex-stop-no-artifact" })
    ).body as { id: string };
    await working(task, lease.id);
    await post(`/v1/leases/${lease.id}/release`, { reason: "stopped" });
    expect(await statusOf(task)).toBe("interrupted");
  });

  it("working の後に開いた PR の成果物が付いてから lease を閉じたら (stopped)、レビューになる", async () => {
    await makeAgent("ex-stop-pr", { capabilities: ["coding"] });
    const task = await workerTask("PR を付けて閉じた");
    const lease = (await makeLease({ project_id: "demo", task_id: task, agent_id: "ex-stop-pr" }))
      .body as { id: string };
    await working(task, lease.id);
    await put("/v1/artifacts", {
      kind: "pr",
      ref: "https://github.com/sample-team/quartetto/pull/109109",
      state: "open",
      task_id: task,
    });
    await post(`/v1/leases/${lease.id}/release`, { reason: "stopped" });
    expect(await statusOf(task)).toBe("review");
  });
});

describe("判断のカードとタスクの待ち (docs/design/task-state.md)", () => {
  const statusOf = async (id: string) =>
    ((await req(`/v1/tasks/${id}`)).body as { status: string }).status;
  const newTask = (title: string, data: Record<string, unknown> = {}) => makeTask({ title, data });
  const cardBody = (ref: string) => ({
    kind: "question_to_human",
    content: "どちら？",
    options: ["A", "B"],
    ref,
  });
  const card = async (ref: string) => {
    const res = await post("/v1/agenda", cardBody(ref));
    expect(res.status).toBe(201);
    return (res.body as { id: string }).id;
  };

  it("タスクに結びついた判断のカードが開いている間は待ちで、done で元に戻る", async () => {
    const id = await newTask("カード待ち");
    expect(await statusOf(id)).toBe("open");
    const a = await card(id);
    expect(await statusOf(id)).toBe("waiting");
    await patch(`/v1/agenda/${a}`, { status: "done" });
    expect(await statusOf(id)).toBe("open");
  });

  it("dropped でも戻り、カードが2枚なら最後の1枚が閉じるまで待ち", async () => {
    const id = await newTask("カード2枚");
    const a = await card(id);
    const b = await card(id);
    await patch(`/v1/agenda/${a}`, { status: "dropped" });
    expect(await statusOf(id)).toBe("waiting");
    await patch(`/v1/agenda/${b}`, { status: "done" });
    expect(await statusOf(id)).toBe("open");
  });

  it("waiting_on human の頼みが残っている間は、カードが閉じても待ち", async () => {
    const id = await newTask("頼みとカード", {
      waiting_on: "human",
      summary: "実機で確認してください",
      human_action: "実機で音を聞く",
      why_human: "人の耳でしか分からない",
      human_where: "browser",
    });
    const a = await card(id);
    await patch(`/v1/agenda/${a}`, { status: "done" });
    expect(await statusOf(id)).toBe("waiting");
  });

  it("タスクでない ref のカードは何も動かさない", async () => {
    expect((await post("/v1/agenda", cardBody("ag_x"))).status).toBe(201);
  });
});

describe("Muse のファイルの成果物の重なり", () => {
  const listRefs = async (taskId: string) =>
    (
      (await req(`/v1/artifacts?task_id=${taskId}&limit=50`)).body as { items: { ref: string }[] }
    ).items
      .map((a) => a.ref)
      .sort();

  it("同じタスクに同じファイル名を上げ直したら、最新の 1 件だけを残す", async () => {
    const task = await makeTask({ title: "上げ直し" });
    const other = await makeTask({ title: "別のタスク" });
    const v1 = "https://muse.ai/files/1/2/aaa/phone-claude.png";
    const v2 = "https://muse.ai/files/1/3/bbb/phone-claude.png";
    const keep = "https://muse.ai/files/1/4/ccc/desk-mac-a.png";
    await put("/v1/artifacts", { kind: "url", ref: v1, task_id: task });
    await put("/v1/artifacts", { kind: "url", ref: keep, task_id: task });
    await put("/v1/artifacts", { kind: "url", ref: v1.replace("aaa", "zzz"), task_id: other });
    await put("/v1/artifacts", { kind: "url", ref: v2, task_id: task });
    expect(await listRefs(task)).toEqual([keep, v2].sort());
    expect(await listRefs(other)).toHaveLength(1);
  });
});

describe("撮り直した録画の成果物", () => {
  it("同じタスクに同じ元のパスの録画を上げ直したら、最新の 1 件だけを残す", async () => {
    const task = await makeTask({ title: "録画の上げ直し" });
    const other = await makeTask({ title: "別のタスクの録画" });
    const hub = "https://quartetto-hub.example/v1/media/";
    const hostPath = "C:\\P\\Saved\\fire_hip_after.mp4";
    const first = `${hub}med_00000000000000a1`;
    const keep = `${hub}med_00000000000000a2`;
    const retake = `${hub}med_00000000000000a3`;
    await put("/v1/artifacts", {
      kind: "video",
      ref: first,
      task_id: task,
      data: { host_path: hostPath },
    });
    await put("/v1/artifacts", {
      kind: "video",
      ref: keep,
      task_id: task,
      data: { host_path: "C:\\P\\Saved\\fire_ads_after.mp4" },
    });
    await put("/v1/artifacts", {
      kind: "video",
      ref: `${hub}med_00000000000000a4`,
      task_id: other,
      data: { host_path: hostPath },
    });
    await put("/v1/artifacts", {
      kind: "video",
      ref: retake,
      task_id: task,
      data: { host_path: hostPath },
    });
    const refs = async (taskId: string) =>
      (
        (await req(`/v1/artifacts?task_id=${taskId}&limit=50`)).body as { items: { ref: string }[] }
      ).items
        .map((a) => a.ref)
        .sort();
    expect(await refs(task)).toEqual([keep, retake].sort());
    expect(await refs(other)).toHaveLength(1);
  });
});

describe("撮り直した画像の成果物", () => {
  it("同じタスクに同じ元のパスの画像を上げ直したら、最新の 1 件だけを残す", async () => {
    const task = await makeTask({ title: "画像の上げ直し" });
    const hub = "https://quartetto-hub.example/v1/media/";
    const hostPath = "C:\\P\\Saved\\before_after.jpg";
    const first = `${hub}med_00000000000000b1`;
    const keep = `${hub}med_00000000000000b2`;
    const retake = `${hub}med_00000000000000b3`;
    await put("/v1/artifacts", {
      kind: "image",
      ref: first,
      task_id: task,
      data: { host_path: hostPath },
    });
    await put("/v1/artifacts", {
      kind: "image",
      ref: keep,
      task_id: task,
      data: { host_path: "C:\\P\\Saved\\other.jpg" },
    });
    // 同じ元のパスの録画は画像の上げ直しで消えない
    await put("/v1/artifacts", {
      kind: "video",
      ref: `${hub}med_00000000000000b4`,
      task_id: task,
      data: { host_path: hostPath },
    });
    await put("/v1/artifacts", {
      kind: "image",
      ref: retake,
      task_id: task,
      data: { host_path: hostPath },
    });
    const refs = (
      (await req(`/v1/artifacts?task_id=${task}&limit=50`)).body as { items: { ref: string }[] }
    ).items
      .map((a) => a.ref)
      .sort();
    expect(refs).toEqual([keep, retake, `${hub}med_00000000000000b4`].sort());
  });
});

describe("人間の訂正 (rule_candidate) の閉じ方", () => {
  const rule = async () => {
    const res = await post("/v1/agenda", {
      kind: "rule_candidate",
      content: "前も言ったよね",
      ref: "utt_0123456789abcdef",
    });
    expect(res.status).toBe(201);
    return (res.body as { id: string }).id;
  };

  it("fix が無ければ done にできず、記憶に書いただけでは閉じない", async () => {
    const id = await rule();
    expect((await patch(`/v1/agenda/${id}`, { status: "done" })).status).toBe(400);
    expect(
      (await patch(`/v1/agenda/${id}`, { status: "done", fix: "mem_0123456789abcdef" })).status,
    ).toBe(400);
    expect(
      (await patch(`/v1/agenda/${id}`, { status: "done", fix: "tsk_ffffffffffffffff" })).status,
    ).toBe(400);
  });

  it("直しのコミットの URL か、ある タスクの id があれば done にでき、fix が残る", async () => {
    const a = await rule();
    const commit = "https://github.com/o/r/commit/e7177a6d340e59ee";
    const res = await patch(`/v1/agenda/${a}`, { status: "done", fix: commit });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "done", resolution: { fix: commit } });

    const b = await rule();
    const task = await makeTask({ title: "仕組みで直す" });
    expect((await patch(`/v1/agenda/${b}`, { status: "done", fix: task })).status).toBe(200);
  });

  it("dropped は理由が要り、ほかの種類の控えは今までどおり閉じられる", async () => {
    const id = await rule();
    expect((await patch(`/v1/agenda/${id}`, { status: "dropped" })).status).toBe(400);
    const res = await patch(`/v1/agenda/${id}`, { status: "dropped", reason: "事実の訂正だけ" });
    expect(res.body).toMatchObject({ status: "dropped", resolution: { reason: "事実の訂正だけ" } });

    const follow = await post("/v1/agenda", { kind: "followup", content: "後で" });
    const fid = (follow.body as { id: string }).id;
    expect((await patch(`/v1/agenda/${fid}`, { status: "done" })).status).toBe(200);
  });
});

describe("人間の発言の followup の閉じ方", () => {
  it("発言より後の答えの返事が fix に無ければ done にできない", async () => {
    const said = await post("/v1/console/messages", { source: "chat", text: "残りタスクは？" });
    const conId = (said.body as { id: string }).id;
    const utt = await post("/v1/utterances", {
      session_id: "console",
      text: "残りタスクは？",
      console_message_id: conId,
    });
    const uttId = (utt.body as { id: string }).id;
    const follow = await post("/v1/agenda", { kind: "followup", content: "残り", ref: uttId });
    const id = (follow.body as { id: string }).id;
    const ack = await post("/v1/console/replies", { text: "すぐに書きます", in_reply_to: conId });
    const ackId = (ack.body as { id: string }).id;

    expect((await patch(`/v1/agenda/${id}`, { status: "done" })).status).toBe(400);
    expect((await patch(`/v1/agenda/${id}`, { status: "done", fix: ackId })).status).toBe(400);
    expect(
      (await patch(`/v1/agenda/${id}`, { status: "done", fix: "cor_ffffffffffffffff" })).status,
    ).toBe(400);

    const answer = await post("/v1/console/replies", {
      text: "残りは 3 点です",
      in_reply_to: conId,
      turn_id: "turn-answer",
    });
    const answerId = (answer.body as { id: string }).id;
    const res = await patch(`/v1/agenda/${id}`, { status: "done", fix: answerId });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "done", resolution: { fix: answerId } });
  });

  it("先の一言の後の qt_console_reply に書いた答えでも閉じられる", async () => {
    const said = await post("/v1/console/messages", { source: "chat", text: "残りは？" });
    const conId = (said.body as { id: string }).id;
    const utt = await post("/v1/utterances", {
      session_id: "console",
      text: "残りは？",
      console_message_id: conId,
    });
    const uttId = (utt.body as { id: string }).id;
    const follow = await post("/v1/agenda", { kind: "followup", content: "残り", ref: uttId });
    const id = (follow.body as { id: string }).id;
    const ack = await post("/v1/console/replies", { text: "すぐに書きます", in_reply_to: conId });
    const ackId = (ack.body as { id: string }).id;
    const again = await post("/v1/console/messages", { source: "chat", text: "「残りは？」" });
    const answer = await post("/v1/console/replies", {
      text: "残りは 3 点です",
      in_reply_to: (again.body as { id: string }).id,
    });
    const answerId = (answer.body as { id: string }).id;

    expect((await patch(`/v1/agenda/${id}`, { status: "done", fix: ackId })).status).toBe(400);
    const res = await patch(`/v1/agenda/${id}`, { status: "done", fix: answerId });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "done", resolution: { fix: answerId } });
  });

  it("端末の発言や ref の無い followup は今までどおり閉じられる", async () => {
    const utt = await post("/v1/utterances", { session_id: "unknown", text: "x" });
    const uttId = (utt.body as { id: string }).id;
    const follow = await post("/v1/agenda", { kind: "followup", content: "x", ref: uttId });
    const id = (follow.body as { id: string }).id;
    expect((await patch(`/v1/agenda/${id}`, { status: "done" })).status).toBe(200);
  });
});

describe("Lease の取得 (6.5, 6.6)", () => {
  it("同じ lease のタスクを付け替えると前の経過を引き継がず、両方のタスクの状態を更新する", async () => {
    await makeAgent("transfer", { capabilities: ["coding"] });
    const first = await workerTask("元の依頼");
    const next = await workerTask("次の依頼");
    const { body } = await makeLease({ project_id: "demo", task_id: first, agent_id: "transfer" });
    const id = (body as { id: string }).id;
    const url = `/v1/leases/${id}`;
    await patch(url, {
      activity_text: "元の依頼の進捗",
      last_activity_at: new Date().toISOString(),
    });
    await working(first, id);
    const changed = await patch(url, { task_id: next });
    expect(changed.body).toMatchObject({
      task_id: next,
      activity_text: null,
      last_activity_at: null,
    });
    const late = await post("/v1/events", {
      type: "worker.status",
      task_id: first,
      lease_id: id,
      payload: { state: "finished", report_status: "done" },
    });
    expect(late.status).toBe(409);
    await working(next, id);
    expect((await req(`/v1/tasks/${first}`)).body).toMatchObject({ status: "interrupted" });
    expect((await req(`/v1/tasks/${next}`)).body).toMatchObject({ status: "in_progress" });
    await patch(url, { task_id: next, activity_text: "次の作業" });
    const events = (await req(`/v1/events?task_id=${next}`)).body as { items: { type: string }[] };
    expect(events.items.filter((e) => e.type === "lease.acquired")).toHaveLength(1);
    await post(`${url}/release`, {});
  });

  it("起動元によらず人間の依頼・プロジェクト・終了状態を割り当て時と付け替え時に照合する", async () => {
    await makeAgent("origin-worker", { capabilities: ["coding"] });
    const acquire = (task_id?: string) =>
      makeLease({ project_id: "demo", task_id, agent_id: "origin-worker" });
    const unasked = await makeTask({ project_id: "demo", notes: "con_0000000000000000" });
    expect((await acquire(unasked)).body).toMatchObject({ error: { code: "not_asked_by_human" } });
    expect((await req(`/v1/tasks/${unasked}`)).body).toMatchObject({
      worker_start: { allowed: false, code: "not_asked_by_human" },
    });
    const cancelled = await workerTask("取り消し済み");
    await patch(`/v1/tasks/${cancelled}`, { status: "cancelled" });
    const unclassified = await makeTask({ notes: requestMessage });
    const other = await acquire();
    const id = (other.body as { id: string }).id;
    for (const task_id of [cancelled, unclassified, unasked]) {
      expect((await acquire(task_id)).status).toBe(409);
      expect((await patch(`/v1/leases/${id}`, { task_id })).status).toBe(409);
    }
    const linked = await makeTask({ project_id: "demo", notes: `人間の依頼（${requestMessage}）` });
    expect((await patch(`/v1/leases/${id}`, { task_id: linked })).status).toBe(200);
    expect((await post(`/v1/leases/${id}/release`, {})).status).toBe(200);
  });

  it("agent を指定して取得でき、lease.acquired イベントが付く", async () => {
    await makeAgent("ex-a", { capabilities: ["coding"] });
    const res = await makeLease({ project_id: "demo", task_id: taskId, agent_id: "ex-a" });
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

  it("未着手のタスクに Worker が付くと、タスクは進行中になり、その変化が経過に残る", async () => {
    await makeAgent("ex-start", { capabilities: ["coding"] });
    const id = await workerTask("着手の確かめ");
    expect(((await req(`/v1/tasks/${id}`)).body as { status: string }).status).toBe("open");
    const res = await makeLease({ project_id: "demo", task_id: id, agent_id: "ex-start" });
    expect(res.status).toBe(201);
    const detail = (await req(`/v1/tasks/${id}`)).body as {
      status: string;
      recent_events: { type: string; payload: unknown }[];
    };
    expect(detail.status).toBe("in_progress");
    expect(detail.recent_events.filter((e) => e.type === "task.status")).toEqual([
      expect.objectContaining({ payload: { from: "open", to: "in_progress" } }),
    ]);
    await post(`/v1/leases/${(res.body as { id: string }).id}/release`, { reason: "done" });
  });

  it("PATCH で activity_text と last_activity_at を送れ、他の PATCH で消えず、120字超は 400", async () => {
    await makeAgent("ex-act", { capabilities: ["coding"] });
    const res = await makeLease({ project_id: "demo", task_id: taskId, agent_id: "ex-act" });
    expect(res.status).toBe(201);
    const lease = res.body as { id: string; activity_text: unknown; last_activity_at: unknown };
    expect(lease.activity_text).toBeNull();
    expect(lease.last_activity_at).toBeNull();
    const at = "2026-11-30T01:00:00.000Z";
    const p = await patch(`/v1/leases/${lease.id}`, {
      activity_text: "テストを書いています",
      last_activity_at: at,
    });
    expect(p.status).toBe(200);
    expect((p.body as { activity_text: string }).activity_text).toBe("テストを書いています");
    expect((p.body as { last_activity_at: string }).last_activity_at).toBe(at);
    // activity を含まない PATCH では消えない
    const p2 = await patch(`/v1/leases/${lease.id}`, { external_ref_patch: { a: 1 } });
    expect((p2.body as { activity_text: string }).activity_text).toBe("テストを書いています");
    await patch(`/v1/leases/${lease.id}`, {
      activity_text: "テストを書いています",
      last_activity_at: "2026-11-30T01:05:00.000Z",
    });
    await patch(`/v1/leases/${lease.id}`, { activity_text: "Authorization: Bearer hidden" });
    const events = await env.DB.prepare(
      "SELECT payload FROM events WHERE lease_id=? AND type='worker.activity' ORDER BY seq",
    )
      .bind(lease.id)
      .all<{ payload: string }>();
    expect(events.results.map((row) => JSON.parse(row.payload).text)).toEqual([
      "テストを書いています",
      "認証情報を含む操作",
    ]);
    expect(
      (await patch(`/v1/leases/${lease.id}`, { activity_text: "💡".repeat(120) })).status,
    ).toBe(200);
    // 120字超は拒む
    expect(
      (await patch(`/v1/leases/${lease.id}`, { activity_text: "あ".repeat(121) })).status,
    ).toBe(400);
    await post(`/v1/leases/${lease.id}/release`, { reason: "done" });
  });

  it("requires を満たさなければ 409 requirements_unmet (L-03)", async () => {
    const res = await makeLease({
      project_id: "demo",
      agent_id: "ex-a",
      requires: ["unity"],
    });
    expect(res.status).toBe(409);
    expect((res.body as { error: { code: string } }).error.code).toBe("requirements_unmet");
  });

  it("使わないにしたエージェントは 409 agent_disabled", async () => {
    await makeAgent("ex-off", { enabled: false, capabilities: ["coding"] });
    const res = await makeLease({ project_id: "demo", agent_id: "ex-off" });
    expect(res.status).toBe(409);
    expect((res.body as { error: { code: string } }).error.code).toBe("agent_disabled");
  });

  it("agent の上限で capacity_exceeded、返せば再び取れる", async () => {
    await makeAgent("ex-one", { max_concurrency: 1 });
    const first = await makeLease({ project_id: "demo", agent_id: "ex-one" });
    expect(first.status).toBe(201);
    const second = await makeLease({ project_id: "demo", agent_id: "ex-one" });
    expect(second.status).toBe(409);
    expect((second.body as { error: { code: string } }).error.code).toBe("capacity_exceeded");
    await post(`/v1/leases/${(first.body as { id: string }).id}/release`, { reason: "done" });
    const third = await makeLease({ project_id: "demo", agent_id: "ex-one" });
    expect(third.status).toBe(201);
    await post(`/v1/leases/${(third.body as { id: string }).id}/release`, { reason: "done" });
  });

  it("pool_id を省略した枠の使用数・上限・停止を候補と取得で共有する", async () => {
    const id = "claude-subscription";
    await put(`/v1/pools/${id}`, { capacity: 1, paused_until: null, description: "Claude" });
    await makeAgent("default-plan-a", { capabilities: ["default-plan"] });
    await makeAgent("default-plan-b", { capabilities: ["default-plan"] });
    const lease = await makeLease({ project_id: "demo", agent_id: "default-plan-a" });
    expect(lease.status).toBe(201);
    const list = await req("/v1/pools");
    expect(list.body).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ id, active: 1 })]),
    });
    const candidates = await req("/v1/candidates?project_id=demo&requires=default-plan");
    expect(candidates.body).toMatchObject({
      candidates: expect.arrayContaining([
        expect.objectContaining({
          agent_id: "default-plan-b",
          pool_id: id,
          pool_active: 1,
          available: false,
        }),
      ]),
    });
    const second = await makeLease({ project_id: "demo", agent_id: "default-plan-b" });
    expect(second.body).toMatchObject({ error: { code: "capacity_exceeded" } });
    await post(`/v1/leases/${(lease.body as { id: string }).id}/release`, { reason: "done" });
    await put(`/v1/pools/${id}`, { paused_until: "2099-01-01T00:00:00.000Z" });
    expect(
      (await makeLease({ project_id: "demo", agent_id: "default-plan-b" })).body,
    ).toMatchObject({ error: { code: "pool_paused" } });
    await put(`/v1/pools/${id}`, { paused_until: null, capacity: null });
  });
  it("pool の上限と停止 (C-02)", async () => {
    const pool = await put("/v1/pools/pool-x", {
      capacity: 1,
      paused_until: null,
      description: "x",
    });
    expect(pool.status).toBe(200);
    await makeAgent("ex-p1", { pool_id: "pool-x" });
    await makeAgent("ex-p2", { pool_id: "pool-x" });
    const first = await makeLease({ project_id: "demo", agent_id: "ex-p1" });
    expect(first.status).toBe(201);
    const second = await makeLease({ project_id: "demo", agent_id: "ex-p2" });
    expect(second.status).toBe(409);
    expect((second.body as { error: { code: string } }).error.code).toBe("capacity_exceeded");
    await post(`/v1/leases/${(first.body as { id: string }).id}/release`, { reason: "done" });
    // pool を停止すると pool_paused
    const future = new Date(Date.now() + 60 * 60_000).toISOString();
    await put("/v1/pools/pool-x", { paused_until: future });
    const paused = await makeLease({ project_id: "demo", agent_id: "ex-p1" });
    expect(paused.status).toBe(409);
    expect((paused.body as { error: { code: string } }).error.code).toBe("pool_paused");
    await put("/v1/pools/pool-x", { paused_until: null });
  });

  it("手動停止と使用量による停止は互いを解除せず、遅い方の期限まで取得できない", async () => {
    const id = "independent-pauses";
    const path = `/v1/pools/${id}`;
    const early = "2098-01-01T00:00:00.000Z";
    const late = "2099-01-01T00:00:00.000Z";
    await put(path, { capacity: null, paused_until: late, description: id });
    await makeAgent("pause-agent", { pool_id: id });
    const acquire = () => makeLease({ project_id: "demo", agent_id: "pause-agent" });
    expect((await put(path, { usage_paused_until: early })).body).toMatchObject({
      manual_paused_until: late,
      usage_paused_until: early,
      paused_until: late,
    });
    expect((await put(path, { usage_paused_until: null })).body).toMatchObject({
      paused_until: late,
    });
    expect((await acquire()).body).toMatchObject({ error: { code: "pool_paused" } });
    await put(path, { usage_paused_until: late });
    await put(path, { paused_until: early });
    expect((await put(path, { paused_until: null })).body).toMatchObject({
      paused_until: late,
      manual_paused_until: null,
    });
    expect((await acquire()).body).toMatchObject({ error: { code: "pool_paused" } });
    expect((await put(path, { usage_paused_until: null })).body).toMatchObject({
      paused_until: null,
    });
    const acquired = await acquire();
    expect(acquired.status).toBe(201);
    await post(`/v1/leases/${(acquired.body as { id: string }).id}/release`, { reason: "done" });
  });

  it("初回測定の失敗を未計測の契約として表示し、再送で契約の設定を戻さない", async () => {
    const path = "/v1/pools/first-failure";
    const failure = { usage_failed_at: "2026-12-13T00:00:00.000Z", usage_failure: "timeout" };
    const initial = { description: "測定対象", capacity: null, paused_until: null, ...failure };
    const created = await put(path, initial);
    expect(created.body).toMatchObject({ ...initial, usage: null });
    const settings = { description: "作業用", capacity: 2, paused_until: "2099-01-01T00:00:00Z" };
    await put(path, settings);
    expect((await put(path, initial)).body).toMatchObject({ ...settings, ...failure, usage: null });
    const usage = {
      windows: [{ kind: "seven_day", percent_used: 32, resets_at: null }],
      level: "ok",
      measured_at: "2026-12-13T00:05:00.000Z",
    };
    expect((await put(path, { usage })).body).toMatchObject({
      ...settings,
      usage,
      usage_failure: null,
      usage_failed_at: null,
    });
  });

  it("契約枠の使用率と残量を書き、ほかの項目を変えずに読み戻す", async () => {
    await put("/v1/pools/pool-u", { capacity: 3, paused_until: null, description: "契約枠" });
    const usage = {
      windows: [
        { kind: "five_hour", percent_used: 82, resets_at: "2026-11-30T03:00:00.000Z" },
        { kind: "seven_day", percent_used: 40, resets_at: null },
        { kind: "extra_tokens", percent_used: 19, resets_at: null, remaining: "残り32億トークン" },
      ],
      level: "save",
      measured_at: "2026-11-30T01:00:00.000Z",
    };
    const res = await put("/v1/pools/pool-u", { usage });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ capacity: 3, description: "契約枠", usage });
    const bad = await put("/v1/pools/pool-u", { usage: { level: "full" } });
    expect(bad.status).toBe(400);
    const usage_failed_at = "2026-11-30T01:05:00.000Z";
    const usage_failure = "timeout";
    expect(
      (await put("/v1/pools/pool-u", { usage_failed_at, usage_failure: "raw error" })).status,
    ).toBe(400);
    expect((await put("/v1/pools/pool-u", { usage_failure })).status).toBe(400);
    const failed = await put("/v1/pools/pool-u", { usage_failed_at, usage_failure });
    expect(failed.body).toMatchObject({ usage, usage_failed_at, usage_failure });
    const kept = await put("/v1/pools/pool-u", { capacity: 4 });
    expect(kept.body).toMatchObject({ capacity: 4, usage, usage_failed_at, usage_failure });
    const legacy = await put("/v1/pools/pool-u", { usage_failed_at });
    expect(legacy.body).toMatchObject({ usage_failed_at, usage_failure: null });
    await put("/v1/pools/pool-u", { usage_failed_at, usage_failure });
    const recovered = await put("/v1/pools/pool-u", { usage });
    expect(recovered.body).toMatchObject({
      capacity: 4,
      usage,
      usage_failed_at: null,
      usage_failure: null,
    });
  });

  it("one_lease_per_project で project_busy (C-02, R-24)", async () => {
    await makeAgent("ex-solo", { config: { one_lease_per_project: true } });
    const first = await makeLease({ project_id: "demo", agent_id: "ex-solo" });
    expect(first.status).toBe(201);
    const second = await makeLease({ project_id: "demo", agent_id: "ex-solo" });
    expect(second.status).toBe(409);
    expect((second.body as { error: { code: string } }).error.code).toBe("project_busy");
    await post(`/v1/leases/${(first.body as { id: string }).id}/release`, { reason: "done" });
  });

  it("エージェントを省くと候補順に取得し、全滅なら no_agent_available (L-02, C-03)", async () => {
    const res = await makeLease({ project_id: "demo", requires: ["coding"] });
    expect(res.status).toBe(201);
    await post(`/v1/leases/${(res.body as { id: string }).id}/release`, { reason: "done" });
    const none = await makeLease({ project_id: "demo", requires: ["agent:muse"] });
    expect(none.status).toBe(409);
    expect((none.body as { error: { code: string } }).error.code).toBe("no_agent_available");
  });

  it("project の default_requires が使われる (D-09)", async () => {
    await makeProject("pc", { config: { default_requires: ["unity"] } });
    await makeAgent("ex-unity", { capabilities: ["unity:6000.3"] });
    const res = await makeLease({ project_id: "pc", agent_id: "ex-unity" });
    expect(res.status).toBe(201);
    await post(`/v1/leases/${(res.body as { id: string }).id}/release`, { reason: "done" });
    const unmet = await makeLease({ project_id: "pc", agent_id: "ex-a" });
    expect(unmet.status).toBe(409);
    expect((unmet.body as { error: { code: string } }).error.code).toBe("requirements_unmet");
  });
});

describe("候補選び (6.7)", () => {
  it("available と reason と使用数が付き、空き順で返る", async () => {
    await makeAgent("ex-off", { enabled: false, capabilities: ["coding"] });
    await makeAgent("ex-a", { capabilities: ["coding"] });
    const res = await req("/v1/candidates?project_id=demo&requires=coding");
    expect(res.status).toBe(200);
    const candidates = (
      res.body as {
        candidates: {
          agent_id: string;
          available: boolean;
          reason: string | null;
          agent_active: number;
        }[];
      }
    ).candidates;
    expect(candidates.map((c) => c.agent_id)).toContain("ex-a");
    // 使わないエージェントは理由付きで出る
    expect(candidates.find((c) => c.agent_id === "ex-off")?.reason).toBe("agent_disabled");
    const first = candidates[0];
    expect(first?.available).toBe(true);
  });
});

describe("候補の並び (M-03: 今すぐ取れる → エージェントの順 → 台の順 → id)", () => {
  it("上限に達した候補だけを後ろへ回す", async () => {
    // エージェントの優先の順で並ぶ
    await makeAgent("ord-z", { capabilities: ["ord"], sort_order: 30 });
    await makeAgent("ord-a", { capabilities: ["ord"], sort_order: 10 });
    await makeAgent("ord-full", { capabilities: ["ord"], max_concurrency: 1, sort_order: 20 });
    const task = await workerTask("上限に達した候補");
    const lease = await post("/v1/leases", {
      agent_id: "ord-full",
      project_id: "demo",
      task_id: task,
    });
    expect(lease.status).toBe(201);
    // ord-z に1件積んでも順は変わらない (稼働数の少ない順はやめた)
    const task2 = await workerTask("空きのある候補");
    expect(
      (await post("/v1/leases", { agent_id: "ord-z", project_id: "demo", task_id: task2 })).status,
    ).toBe(201);
    const res = await req("/v1/candidates?project_id=demo&requires=ord");
    const ids = (res.body as { candidates: { agent_id: string }[] }).candidates.map(
      (c) => c.agent_id,
    );
    expect(ids).toEqual(["ord-a", "ord-z", "ord-full"]);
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

describe("Artifact の種類の正し", () => {
  it("種類が url の GitHub のコミットの URL は commit として残す", async () => {
    const ref = "https://github.com/sample-team/demo/commit/0123abcd4567";
    const res = await put("/v1/artifacts", { kind: "url", ref, task_id: taskId });
    expect(res.status).toBe(200);
    expect((res.body as { kind: string }).kind).toBe("commit");
    const again = await put("/v1/artifacts", { kind: "url", ref, task_id: taskId });
    expect((again.body as { id: string }).id).toBe((res.body as { id: string }).id);
  });
});

describe("サービスの入口の URL", () => {
  it("Diversion の入口やコミット以外の URL は成果物として受け付けない", async () => {
    for (const ref of [
      "https://app.diversion.dev",
      "https://app.diversion.dev/repo/dv.repo.86b4dde2-29ad/files",
      "https://github.com/",
    ]) {
      const res = await put("/v1/artifacts", { kind: "url", ref, task_id: taskId });
      expect(res.status).toBe(400);
    }
    const commit = "https://app.diversion.dev/repo/dv.repo.86b4dde2-29ad/commit/dv.commit.183/view";
    const ok = await put("/v1/artifacts", { kind: "url", ref: commit, task_id: taskId });
    expect(ok.status).toBe(200);
    expect((ok.body as { kind: string }).kind).toBe("commit");
  });
});

describe("Artifact の data の上書き", () => {
  it("data は渡した鍵だけを上書きし、ほかの鍵は残す", async () => {
    await put("/v1/artifacts", {
      kind: "pr",
      ref: "sample-team/demo#8",
      state: "open",
      data: { repo: "sample-team/demo", title: "題", head_sha: "a1", ci: null },
    });
    const updated = await put("/v1/artifacts", {
      kind: "pr",
      ref: "sample-team/demo#8",
      data: { head_sha: "b2", ci: "pending" },
    });
    expect((updated.body as { data: Record<string, unknown> }).data).toEqual({
      repo: "sample-team/demo",
      title: "題",
      head_sha: "b2",
      ci: "pending",
    });
  });
});

describe("冪等キー (H-06)", () => {
  it("別の経路に同じキーを付けても先の応答を返さない", async () => {
    const headers = { "Idempotency-Key": "different-actions" };
    const agenda = await post("/v1/agenda", { kind: "followup", content: "経路の確認" }, headers);
    expect(agenda.status).toBe(201);
    const input = { project_id: "demo", title: "別の作業" };
    const task = await post("/v1/tasks", input, headers);
    expect(task.body).toMatchObject(input);
    expect(
      (await post("/v1/agenda", { kind: "followup", content: "経路の確認" }, headers)).body,
    ).toEqual(agenda.body);
  });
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
      source_kind: "system",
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
      source_kind: "system",
    });
    expect(replaced.status).toBe(201);
    const old = await req("/v1/memories?status=superseded");
    expect((old.body as { items: { id: string }[] }).items.map((m) => m.id)).toContain(id);
  });

  it("supersede と PATCH の reason を古い行の change_reason に残し、GET で返す", async () => {
    const body = {
      scope: "global",
      kind: "fact",
      content: "理由の確かめの記憶",
      source: "doc:test",
      source_kind: "system",
    };
    const a = ((await post("/v1/memories", body)).body as { id: string }).id;
    const replaced = await post(`/v1/memories/${a}/supersede`, {
      ...body,
      content: "理由の確かめの記憶（新）",
      reason: "後の決まりで変わった",
    });
    expect(replaced.status).toBe(201);
    const b = ((await post("/v1/memories", body)).body as { id: string }).id;
    expect(
      (await patch(`/v1/memories/${b}`, { status: "superseded", reason: "重なり" })).status,
    ).toBe(200);
    const c = ((await post("/v1/memories", body)).body as { id: string }).id;
    await patch(`/v1/memories/${c}`, { status: "superseded" });
    const items = (
      (await req("/v1/memories?status=superseded&touch=false")).body as {
        items: { id: string; change_reason: string | null }[];
      }
    ).items;
    const reasonOf = (id: string) => items.find((m) => m.id === id)?.change_reason;
    expect(reasonOf(a)).toBe("後の決まりで変わった");
    expect(reasonOf(b)).toBe("重なり");
    expect(reasonOf(c)).toBeNull();
    const fresh = (replaced.body as { change_reason: string | null }).change_reason;
    expect(fresh).toBeNull();
    const tooLong = await patch(`/v1/memories/${c}`, {
      status: "superseded",
      reason: "あ".repeat(201),
    });
    expect(tooLong.status).toBe(400);
  });

  it("記号を含む語でも検索でき、空白で区切った語はすべてを含むものだけを返す", async () => {
    const created = await post("/v1/memories", {
      scope: "global",
      kind: "fact",
      content: "FIX-33 は qt_* を登録し直す",
      source: "doc:test",
      source_kind: "system",
    });
    const id = (created.body as { id: string }).id;
    const ids = async (q: string) => {
      const res = await req(`/v1/memories?q=${encodeURIComponent(q)}`);
      expect(res.status).toBe(200);
      return (res.body as { items: { id: string }[] }).items.map((m) => m.id);
    };
    expect(await ids("FIX-33")).toContain(id);
    expect(await ids("qt_* 登録し")).toContain(id);
    expect(await ids("FIX-33 夜に回す")).not.toContain(id);
    expect(await ids('"FIX')).not.toContain(id);
  });
});

describe("文脈ダイジェスト (6.9)", () => {
  it("decision が含まれる", async () => {
    await post("/v1/memories", {
      scope: "global",
      kind: "decision",
      content: "言語は TypeScript にする",
      source: "user",
      source_kind: "human",
      quote: "TypeScriptで",
    });
    const res = await req("/v1/context?max_chars=8000");
    const body = res.body as { text: string; truncated: boolean };
    expect(body.text).toContain("言語は TypeScript にする");
    expect(body.text).toContain("TypeScriptで");
  });
});

describe("Console の発言の utterances", () => {
  it("console_message_id 付きで入り、同じ発言の二度目は同じ id を duplicate で返す", async () => {
    const body = {
      session_id: "console",
      text: "様子を見て",
      console_message_id: "con_00000000000000aa",
    };
    const first = await post("/v1/utterances", body);
    expect(first.status).toBe(201);
    const id = (first.body as { id: string }).id;
    const again = await post("/v1/utterances", body);
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ id, duplicate: true });
    const list = (await req("/v1/utterances")).body as {
      items: { id: string; console_message_id: string | null }[];
    };
    expect(list.items.filter((u) => u.console_message_id === "con_00000000000000aa")).toEqual([
      expect.objectContaining({ id }),
    ]);
    // 端末の発言は console_message_id 無しでいままでどおり何度でも入る
    expect((await post("/v1/utterances", { session_id: "unknown", text: "x" })).status).toBe(201);
    expect((await post("/v1/utterances", { session_id: "unknown", text: "x" })).status).toBe(201);
  });
});

describe("journal の上書き", () => {
  it("無い日は base_updated_at 無しで書け、ある日は読んだ版にだけ上書きできる", async () => {
    const first = await put("/v1/journal/2026-01-02", { summary: "朝", refs: ["r1"] });
    expect(first.status).toBe(200);
    const base = (first.body as { updated_at: string }).updated_at;

    const blind = await put("/v1/journal/2026-01-02", { summary: "上書き" });
    expect(blind.status).toBe(409);
    expect(blind.body).toMatchObject({
      error: { code: "stale_base", details: { summary: "朝", refs: ["r1"], updated_at: base } },
    });

    const stale = await put("/v1/journal/2026-01-02", {
      summary: "上書き",
      base_updated_at: "2000-01-01T00:00:00.000Z",
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ error: { details: { summary: "朝", updated_at: base } } });

    const ok = await put("/v1/journal/2026-01-02", {
      summary: "朝と昼",
      refs: ["r1", "r2"],
      base_updated_at: base,
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ summary: "朝と昼", refs: ["r1", "r2"] });
    expect((await req("/v1/journal/2026-01-02")).body).toMatchObject({ summary: "朝と昼" });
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

describe("SSH 証明書 (FIX-03, 6.8, H-08)", () => {
  function b64(bytes: Uint8Array): string {
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  }
  function sshStr(bytes: Uint8Array): Uint8Array {
    const out = new Uint8Array(4 + bytes.length);
    new DataView(out.buffer).setUint32(0, bytes.length);
    out.set(bytes, 4);
    return out;
  }
  async function makeEd25519(): Promise<{ publicLine: string; seedB64: string }> {
    const pair = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as { x: string };
    const rawPub = new Uint8Array(
      atob(jwk.x.replace(/-/g, "+").replace(/_/g, "/"))
        .split("")
        .map((ch) => ch.charCodeAt(0)),
    );
    const blob = new Uint8Array([
      ...sshStr(new TextEncoder().encode("ssh-ed25519")),
      ...sshStr(rawPub),
    ]);
    const pkcs8 = new Uint8Array(
      (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
    );
    const seed = pkcs8.subarray(pkcs8.length - 32);
    return { publicLine: `ssh-ed25519 ${b64(blob)} test`, seedB64: b64(new Uint8Array(seed)) };
  }
  function readStr(buf: Uint8Array, off: number): { text: string; next: number } {
    const len = new DataView(buf.buffer, buf.byteOffset + off, 4).getUint32(0);
    const bytes = buf.subarray(off + 4, off + 4 + len);
    return { text: new TextDecoder().decode(bytes), next: off + 4 + len };
  }
  function certPrincipals(certificate: string): string[] {
    const blob = new Uint8Array(
      atob(certificate.split(" ")[1] ?? "")
        .split("")
        .map((ch) => ch.charCodeAt(0)),
    );
    let off = 0;
    off = readStr(blob, off).next; // cert type
    off = readStr(blob, off).next; // nonce
    off = readStr(blob, off).next; // public key
    off += 8; // serial
    off += 4; // cert type
    off = readStr(blob, off).next; // key id
    const principalsBuf = readStr(blob, off);
    const inner = new Uint8Array(
      atob(b64(new Uint8Array([...new TextEncoder().encode(principalsBuf.text)]))) === ""
        ? []
        : new TextEncoder().encode(principalsBuf.text),
    );
    void inner;
    // principals は長さ付き文字列の連結。生バイトから直接読む
    const raw = blob.subarray(
      off + 4,
      off + 4 + new DataView(blob.buffer, blob.byteOffset + off, 4).getUint32(0),
    );
    const names: string[] = [];
    let p = 0;
    while (p < raw.length) {
      const r = readStr(raw, p);
      names.push(r.text);
      p = r.next;
    }
    return names;
  }

  function certFields(certificate: string): { serialHex: string; keyId: string; extText: string } {
    const blob = new Uint8Array(
      atob(certificate.split(" ")[1] ?? "")
        .split("")
        .map((ch) => ch.charCodeAt(0)),
    );
    let off = 0;
    off = readStr(blob, off).next; // cert type
    off = readStr(blob, off).next; // nonce
    off = readStr(blob, off).next; // public key
    const serialHex = Array.from(blob.subarray(off, off + 8), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    off += 8; // serial
    off += 4; // cert type
    const keyId = readStr(blob, off);
    off = keyId.next;
    off = readStr(blob, off).next; // principals
    off += 8 + 8; // valid after / before
    off = readStr(blob, off).next; // critical options
    const ext = readStr(blob, off);
    return { serialHex, keyId: keyId.text, extText: ext.text };
  }

  it("証明書の細部が FIX-14 に合う (シリアルは乱数、Key ID に発行時刻、拡張は permit-pty だけ)", async () => {
    const ca = await makeEd25519();
    (env as unknown as Record<string, unknown>).SSH_CA_PRIVATE_KEY = ca.seedB64;
    await makeHost("mac-b", { ssh_user: "user" });
    const user = await makeEd25519();
    const one = certFields(
      (
        (await post("/v1/ssh/cert", { public_key: user.publicLine, host: "mac-b" })).body as {
          certificate: string;
        }
      ).certificate,
    );
    const two = certFields(
      (
        (await post("/v1/ssh/cert", { public_key: user.publicLine, host: "mac-b" })).body as {
          certificate: string;
        }
      ).certificate,
    );
    expect(one.serialHex).not.toBe(two.serialHex);
    expect(one.keyId).toMatch(/^quartetto-mac-b-\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    expect(one.extText).toContain("permit-pty");
    for (const banned of [
      "permit-X11-forwarding",
      "permit-agent-forwarding",
      "permit-port-forwarding",
      "permit-user-rc",
    ]) {
      expect(one.extText).not.toContain(banned);
    }
  });

  it("台の ssh_user を principal にした証明書を発行する", async () => {
    const ca = await makeEd25519();
    (env as unknown as Record<string, unknown>).SSH_CA_PRIVATE_KEY = ca.seedB64;
    await makeHost("mac-b", { ssh_user: "user" });
    const user = await makeEd25519();
    const res = await post("/v1/ssh/cert", { public_key: user.publicLine, host: "mac-b" });
    expect(res.status).toBe(200);
    const body = res.body as { certificate: string; valid_before: string };
    expect(body.certificate.startsWith("ssh-ed25519-cert-v01@openssh.com ")).toBe(true);
    expect(certPrincipals(body.certificate)).toEqual(["user"]);
    const validBefore = Date.parse(body.valid_before);
    expect(validBefore).toBeGreaterThan(Date.now() + 3500_000);
    expect(validBefore).toBeLessThan(Date.now() + 3700_000);
  });

  it("使わないにした台にも証明書を発行する", async () => {
    const ca = await makeEd25519();
    (env as unknown as Record<string, unknown>).SSH_CA_PRIVATE_KEY = ca.seedB64;
    await makeHost("mac-b", { ssh_user: "user" }, false);
    const user = await makeEd25519();
    const res = await post("/v1/ssh/cert", { public_key: user.publicLine, host: "mac-b" });
    expect(res.status).toBe(200);
    const body = res.body as { certificate: string };
    expect(certPrincipals(body.certificate)).toEqual(["user"]);
  });

  it("知らない host は 404 not_found", async () => {
    const user = await makeEd25519();
    const res = await post("/v1/ssh/cert", { public_key: user.publicLine, host: "m9" });
    expect(res.status).toBe(404);
    expect((res.body as { error: { code: string } }).error.code).toBe("not_found");
  });

  it("CA 未設定は 503", async () => {
    (env as unknown as Record<string, unknown>).SSH_CA_PRIVATE_KEY = undefined;
    const user = await makeEd25519();
    const res = await post("/v1/ssh/cert", { public_key: user.publicLine, host: "mac-b" });
    expect(res.status).toBe(503);
  });

  it("発行は1分に5回まで (H-08)", async () => {
    const ca = await makeEd25519();
    (env as unknown as Record<string, unknown>).SSH_CA_PRIVATE_KEY = ca.seedB64;
    const user = await makeEd25519();
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) {
      const res = await post("/v1/ssh/cert", { public_key: user.publicLine, host: "mac-b" });
      statuses.push(res.status);
    }
    expect(statuses).toContain(429);
    expect(statuses.filter((s) => s === 200).length).toBeLessThanOrEqual(5);
  });

  describe("Muse 専用の鍵", () => {
    async function museReq(key: string, path: string, init: RequestInit = {}) {
      const headers = new Headers(init.headers);
      headers.set("Authorization", `Bearer ${key}`);
      if (init.body) headers.set("Content-Type", "application/json");
      const res = await app.request(path, { ...init, headers }, env);
      return { status: res.status, text: await res.text() };
    }

    async function issue(hosts: string[]): Promise<{ id: string; key: string }> {
      const res = await post("/v1/muse-keys", { name: "muse", hosts });
      expect(res.status).toBe(201);
      return res.body as { id: string; key: string };
    }

    it("発行は平文を1度だけ返し、D1 にはハッシュだけを置く。一覧に平文は出ない", async () => {
      const issued = await issue(["mac-a", "mac-b"]);
      expect(issued.key).toMatch(/^qtm_[A-Za-z0-9_-]{43}$/);
      const row = await env.DB.prepare("SELECT * FROM muse_keys WHERE id = ?")
        .bind(issued.id)
        .first<Record<string, string>>();
      expect(JSON.stringify(row)).not.toContain(issued.key);
      expect(row?.token_hash).toMatch(/^[0-9a-f]{64}$/);
      const list = await req("/v1/muse-keys");
      expect(JSON.stringify(list.body)).not.toContain(issued.key);
      expect(JSON.stringify(list.body)).not.toContain("token_hash");
    });

    it("鍵に許した host の証明書は出せ、それ以外の host は 403", async () => {
      const ca = await makeEd25519();
      (env as unknown as Record<string, unknown>).SSH_CA_PRIVATE_KEY = ca.seedB64;
      await makeHost("mac-b", { ssh_user: "user" });
      await makeHost("m9", { ssh_user: "user" });
      await env.DB.prepare("DELETE FROM events WHERE type = 'ssh.cert_issued'").run();
      const { id, key } = await issue(["mac-b"]);
      const user = await makeEd25519();
      const ok = await museReq(key, "/v1/ssh/cert", {
        method: "POST",
        body: JSON.stringify({ public_key: user.publicLine, host: "mac-b" }),
      });
      expect(ok.status).toBe(200);
      expect(certPrincipals((JSON.parse(ok.text) as { certificate: string }).certificate)).toEqual([
        "user",
      ]);
      const issuedEvent = await env.DB.prepare(
        "SELECT payload FROM events WHERE type = 'ssh.cert_issued' ORDER BY seq DESC LIMIT 1",
      ).first<{ payload: string }>();
      expect(JSON.parse(issuedEvent?.payload ?? "{}").muse_key_id).toBe(id);
      const ng = await museReq(key, "/v1/ssh/cert", {
        method: "POST",
        body: JSON.stringify({ public_key: user.publicLine, host: "m9" }),
      });
      expect(ng.status).toBe(403);
    });

    it("中継は鍵に許した host の open/ws/up/down/close/status だけを通す", async () => {
      const { key } = await issue(["mac-b"]);
      const allowed: [string, string][] = [
        ["GET", "/v1/relay/mac-b/status"],
        ["POST", "/v1/relay/mac-b/open"],
        ["GET", "/v1/relay/mac-b/ws"],
        ["POST", "/v1/relay/mac-b/s1/up?seq=0"],
        ["GET", "/v1/relay/mac-b/s1/down?from=0"],
        ["POST", "/v1/relay/mac-b/s1/close"],
      ];
      for (const [method, path] of allowed) {
        // テストの env には RELAY_HUB が無いので中継そのものは 500 になるが、
        // 認証と範囲の検査は越えている。status だけは D1 を読むので 200
        const res = await museReq(key, path, { method });
        const expected = path.endsWith("/status") ? 200 : 500;
        expect([method, path, res.status]).toEqual([method, path, expected]);
      }
      const denied: [string, string][] = [
        ["GET", "/v1/relay/mac-a/status"],
        ["POST", "/v1/relay/mac-a/open"],
        ["GET", "/v1/relay/mac-b/open"],
        ["GET", "/v1/relay/mac-a/ws"],
        ["POST", "/v1/relay/mac-b/ws"],
        ["POST", "/v1/relay/mac-b/s1/down"],
      ];
      for (const [method, path] of denied) {
        const res = await museReq(key, path, { method });
        expect([method, path, res.status]).toEqual([method, path, 403]);
      }
    });

    it("それ以外の /v1 はすべて 403。鍵の発行・取り消しも鍵自身ではできない", async () => {
      const { id, key } = await issue(["mac-b"]);
      const denied: [string, string, unknown?][] = [
        ["GET", "/v1/tasks"],
        ["GET", "/v1/agents"],
        ["GET", "/v1/projects"],
        ["POST", "/v1/tasks", { title: "x" }],
        ["GET", "/v1/console/conversation"],
        ["GET", "/v1/muse-keys"],
        ["POST", "/v1/muse-keys", { hosts: ["mac-a"] }],
        ["POST", `/v1/muse-keys/${id}/revoke`],
        ["POST", `/v1/muse-keys/${id}/hosts`, { hosts: ["mac-a"] }],
        ["GET", "/v1/ssh/cert"],
      ];
      for (const [method, path, body] of denied) {
        const res = await museReq(key, path, {
          method,
          body: body ? JSON.stringify(body) : undefined,
        });
        expect([method, path, res.status]).toEqual([method, path, 403]);
      }
    });

    it("ホスト鍵は鍵に許した host の分だけ返る", async () => {
      await makeHost("mac-b", { ssh_user: "user", ssh_host_key: "ssh-ed25519 AAAAm5" });
      await makeHost("m9", { ssh_user: "user", ssh_host_key: "ssh-ed25519 AAAAm9" });
      const { key } = await issue(["mac-b"]);
      const res = await museReq(key, "/v1/muse/hosts");
      expect(res.status).toBe(200);
      expect(JSON.parse(res.text)).toEqual({
        items: [{ host: "mac-b", user: "user", host_key: "ssh-ed25519 AAAAm5" }],
      });
    });

    it("鍵に後から足した台も返る", async () => {
      await makeHost("w9", {
        ssh_user: "user",
        ssh_host_key: "ssh-ed25519 AAAAw9",
      });
      const { id, key } = await issue(["x9"]);
      expect(JSON.parse((await museReq(key, "/v1/muse/hosts")).text)).toEqual({ items: [] });
      const updated = await post(`/v1/muse-keys/${id}/hosts`, { hosts: ["w9"] });
      expect(updated.status).toBe(200);
      expect((updated.body as { hosts: string[] }).hosts).toEqual(["w9"]);
      expect(JSON.parse((await museReq(key, "/v1/muse/hosts")).text)).toEqual({
        items: [{ host: "w9", user: "user", host_key: "ssh-ed25519 AAAAw9" }],
      });
    });

    it("使わないにした台も、鍵に許していれば返る", async () => {
      await makeHost("mac-b", { ssh_user: "user", ssh_host_key: "ssh-ed25519 AAAAm5" }, false);
      const { key } = await issue(["mac-b"]);
      const res = await museReq(key, "/v1/muse/hosts");
      expect(JSON.parse(res.text)).toEqual({
        items: [{ host: "mac-b", user: "user", host_key: "ssh-ed25519 AAAAm5" }],
      });
    });

    it("道具は鍵で取れ、Hub の URL が焼き込まれている", async () => {
      const { key } = await issue(["mac-b"]);
      const headers = new Headers({ Authorization: `Bearer ${key}` });
      const res = await app.request("https://hub.example/v1/muse/tool", { headers }, env);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text.startsWith("#!/usr/bin/env node")).toBe(true);
      expect(text).toContain('"https://hub.example"');
      expect(text).not.toContain("__QUARTETTO_HUB_URL__");
      const anonymous = await app.request("https://hub.example/v1/muse/tool", {}, env);
      expect(anonymous.status).toBe(401);
    });

    it("取り消した鍵は 401", async () => {
      const { id, key } = await issue(["mac-b"]);
      expect((await museReq(key, "/v1/muse/hosts")).status).toBe(200);
      const revoked = await post(`/v1/muse-keys/${id}/revoke`, {});
      expect(revoked.status).toBe(200);
      expect((revoked.body as { revoked_at: string | null }).revoked_at).not.toBeNull();
      expect((await museReq(key, "/v1/muse/hosts")).status).toBe(401);
    });
  });
});

describe("conductor-memory の記憶スキーマ (0016)", () => {
  it("lesson を登録でき、明示した source_kind をそのまま返す", async () => {
    const created = await post("/v1/memories", {
      scope: "global",
      kind: "lesson",
      content: "訂正から学んだ教訓",
      source: "user",
      source_kind: "human",
    });
    expect(created.status).toBe(201);
    expect((created.body as { kind: string }).kind).toBe("lesson");
    expect((created.body as { source_kind: string }).source_kind).toBe("human");
  });
  it("source_kind を明示でき、content が1000字を超えると 400", async () => {
    const ext = await post("/v1/memories", {
      scope: "global",
      kind: "fact",
      content: "外部の事実",
      source: "pr:comment",
      source_kind: "external",
    });
    expect(ext.status).toBe(201);
    expect((ext.body as { source_kind: string }).source_kind).toBe("external");
    const tooLong = await post("/v1/memories", {
      scope: "global",
      kind: "fact",
      content: "あ".repeat(1001),
      source: "doc:test",
      source_kind: "system",
    });
    expect(tooLong.status).toBe(400);
  });
  it("lesson・decision・preference は content が120字を超えると 400、fact は通る", async () => {
    for (const kind of ["lesson", "decision", "preference"]) {
      const ok = await post("/v1/memories", {
        scope: "global",
        kind,
        content: "あ".repeat(120),
        source: "doc:test",
        source_kind: "system",
      });
      expect(ok.status).toBe(201);
      const tooLong = await post("/v1/memories", {
        scope: "global",
        kind,
        content: "あ".repeat(121),
        source: "doc:test",
        source_kind: "system",
      });
      expect(tooLong.status).toBe(400);
    }
    const fact = await post("/v1/memories", {
      scope: "global",
      kind: "fact",
      content: "あ".repeat(121),
      source: "doc:test",
      source_kind: "system",
    });
    expect(fact.status).toBe(201);
  });
  it("ID 指定で取得できる", async () => {
    const created = await post("/v1/memories", {
      scope: "global",
      kind: "fact",
      content: "ID指定の事実",
      source: "doc:test",
      source_kind: "system",
    });
    const id = (created.body as { id: string }).id;
    const res = await req(`/v1/memories?id=${id}`);
    expect((res.body as { items: { id: string }[] }).items.map((m) => m.id)).toEqual([id]);
  });
});

describe("conductor-memory の文脈と summary", () => {
  it("/v1/context の索引に fact と lesson が ID・scope・出所つきで出て、未処理の依頼と直近の成果物も出る", async () => {
    await post("/v1/memories", {
      scope: "quartetto",
      kind: "fact",
      content: "索引に出る事実XYZ",
      source: "doc:test",
      source_kind: "system",
    });
    await post("/v1/memories", {
      scope: "global",
      kind: "lesson",
      content: "索引に出る教訓XYZ",
      source: "user",
      source_kind: "human",
    });
    await post("/v1/agenda", { kind: "followup", content: "未処理の依頼XYZ" });
    await put("/v1/artifacts", { kind: "doc", ref: "docs/design/xyz.md" });
    const res = await req("/v1/context?max_chars=8000");
    const text = (res.body as { text: string }).text;
    expect(text).toContain("## 記憶の索引");
    expect(text).toContain("索引に出る事実XYZ");
    expect(text).toContain("索引に出る教訓XYZ");
    expect(text).toContain("mem_");
    expect(text).toContain("未処理の依頼");
    expect(text).toContain("未処理の依頼XYZ");
    expect(text).toContain("直近の成果物");
    expect(text).toContain("docs/design/xyz.md");
  });
  it("/v1/summary に未処理の依頼と active な memory の件数が出る", async () => {
    const res = await req("/v1/summary");
    const body = res.body as { unprocessed_instructions: number; active_memories: number };
    expect(body.unprocessed_instructions).toBeGreaterThanOrEqual(1);
    expect(body.active_memories).toBeGreaterThanOrEqual(1);
  });
  it("/v1/artifacts は kind と task_id で絞れる", async () => {
    await put("/v1/artifacts", { kind: "url", ref: "https://example.com/a" });
    const res = await req("/v1/artifacts?kind=url");
    const items = (res.body as { items: { kind: string; ref: string }[] }).items;
    expect(items.length).toBeGreaterThanOrEqual(1);
    expect(items.every((i) => i.kind === "url")).toBe(true);
  });
  it("/v1/artifacts は ref_prefix で、50 バイトを超える前方一致でも絞れる", async () => {
    await put("/v1/artifacts", {
      kind: "doc",
      ref: "https://claude.ai/artifact/AbCdEfGhIjKlMnOpQrStUv#clip-1",
    });
    await put("/v1/artifacts", {
      kind: "doc",
      ref: "https://claude.ai/artifact/ZzZzEfGhIjKlMnOpQrStUv",
    });
    const hit = await req(
      `/v1/artifacts?kind=doc&ref_prefix=${encodeURIComponent("https://claude.ai/artifact/AbCdEfGhIjKlMnOpQrStUv")}`,
    );
    const refs = (hit.body as { items: { ref: string }[] }).items.map((i) => i.ref);
    expect(refs).toEqual(["https://claude.ai/artifact/AbCdEfGhIjKlMnOpQrStUv#clip-1"]);
    const miss = await req(
      `/v1/artifacts?kind=doc&ref_prefix=${encodeURIComponent("https://claude.ai/artifact/NoSuchArtifact0000000")}`,
    );
    expect((miss.body as { items: unknown[] }).items).toHaveLength(0);
  });
});

describe("dreaming (conductor-memory)", () => {
  it("重複は自動で統合され、提案が artifact に登録され、2回目は走らない", async () => {
    const { runDreaming } = await import("../src/dreaming.js");
    await post("/v1/memories", {
      scope: "dream-scope",
      kind: "fact",
      content: "重複する事実です",
      source: "doc:test",
      source_kind: "system",
    });
    await post("/v1/memories", {
      scope: "dream-scope",
      kind: "fact",
      content: "重複する事実です。",
      source: "doc:test",
      source_kind: "system",
    });
    const first = await runDreaming(env, "2099-01-01");
    expect(first.already).toBe(false);
    expect(first.merged).toBeGreaterThanOrEqual(1);
    const list = await req("/v1/artifacts?kind=dreaming_proposal");
    expect((list.body as { items: { ref: string }[] }).items.map((i) => i.ref)).toContain(
      "dreaming:2099-01-01",
    );
    const second = await runDreaming(env, "2099-01-01");
    expect(second.already).toBe(true);
  });
  it("提案は整理役が読む artifact に残し、昇格の候補だけを Conductor の要対応にする。矛盾は逆の組だけ", async () => {
    const { runDreaming } = await import("../src/dreaming.js");
    const addMemory = async (kind: string, content: string): Promise<string> => {
      const res = await post("/v1/memories", {
        scope: "dream-scope2",
        kind,
        content,
        source: "doc:test",
        source_kind: "system",
      });
      expect(res.status).toBe(201);
      return (res.body as { id: string }).id;
    };
    // 2026-12-02 に矛盾と誤判定された4組は矛盾にならない
    const falseIds: string[] = [];
    for (const content of [
      "セッションを変えない",
      "成果物の最後の関門",
      "Muse の催促",
      "Muse の作業の取り込み",
      "使用量が尽きそうなら Muse に任せる",
      "上限の手前では返事と振り分けだけ",
      "Console はリアルタイムのチャット",
      "Console の見た目は手本に従う",
    ]) {
      falseIds.push(await addMemory("decision", content));
    }
    const trueA = await addMemory("decision", "マージは人間が行う");
    const trueB = await addMemory("decision", "Conductor がマージする");
    await addMemory("lesson", "昇格候補の教訓です");

    const result = await runDreaming(env, "2099-01-02");
    expect(result.already).toBe(false);

    // 人間へのカードは作らない。整理役が受け持つ提案は要対応にせず、昇格の候補だけを Conductor の要対応にする
    const agenda = await req("/v1/agenda?status=open");
    const all = (agenda.body as { items: { kind: string; ref: string | null; content: string }[] })
      .items;
    expect(all.some((i) => i.ref === "dreaming:2099-01-02")).toBe(false);
    const items = all.filter((i) => i.ref === "promotion:2099-01-02");
    expect(items.some((i) => i.kind === "question_to_human")).toBe(false);
    expect(items.filter((i) => i.kind === "followup")).toHaveLength(1);
    expect(items[0]?.content).toContain("CLAUDE.md への昇格");

    // artifact は整理役待ちで、矛盾は逆の組 (マージの担い手) だけ
    const list = await req("/v1/artifacts?kind=dreaming_proposal");
    const artifact = (
      list.body as { items: { ref: string; state: string; data: unknown }[] }
    ).items.find((i) => i.ref === "dreaming:2099-01-02");
    expect(artifact?.state).toBe("needs_organizer");
    const data =
      typeof artifact?.data === "string" ? JSON.parse(artifact.data) : (artifact?.data as never);
    const proposals = (data as { proposals: { type: string; ids?: string[] }[] }).proposals;
    const conflicts = proposals.filter((p) => p.type === "conflict");
    expect(conflicts).toHaveLength(1);
    expect([...(conflicts[0]?.ids ?? [])].sort()).toEqual([trueA, trueB].sort());
    expect(conflicts.some((p) => (p.ids ?? []).some((id) => falseIds.includes(id)))).toBe(false);
    expect(proposals.some((p) => p.type === "promotion_candidate")).toBe(true);
  });
  it("POST /v1/dreaming/run はその日の分が済んでいても時刻つきの ref で洗い出し、cron の2回目は飛ばす", async () => {
    const { handleDreamingScheduled } = await import("../src/dreaming.js");
    const refs = async () =>
      (
        (await req("/v1/artifacts?kind=dreaming_proposal&limit=200")).body as {
          items: { ref: string }[];
        }
      ).items.map((i) => i.ref);
    await handleDreamingScheduled(env);
    const daily = (await refs()).filter(
      (r) => /^dreaming:\d{4}-\d{2}-\d{2}$/.test(r) && !r.startsWith("dreaming:2099"),
    );
    expect(daily).toHaveLength(1);

    const run = await post("/v1/dreaming/run", {});
    expect(run.status).toBe(200);
    const out = run.body as { ref: string; proposals: number; already: boolean };
    expect(out.already).toBe(false);
    expect(out.ref).toMatch(new RegExp(`^${daily[0]}T\\d{2}:\\d{2}$`));
    expect(typeof out.proposals).toBe("number");
    expect(await refs()).toContain(out.ref);

    await handleDreamingScheduled(env);
    expect((await refs()).filter((r) => r === daily[0])).toHaveLength(1);

    const latest = await req("/v1/dreaming/latest");
    expect((latest.body as { latest: { ref: string } | null }).latest?.ref).toBe(out.ref);
  });
});

describe("記憶の見直し (docs/design/memory-review.md)", () => {
  const mem = async (content: string): Promise<string> => {
    const res = await post("/v1/memories", {
      scope: "global",
      kind: "lesson",
      content,
      source: "human",
      source_kind: "system",
    });
    expect(res.status).toBe(201);
    return (res.body as { id: string }).id;
  };
  const memStatus = async (id: string) => {
    for (const status of ["active", "superseded", "deleted"]) {
      const res = await req(`/v1/memories?id=${id}&status=${status}`);
      const items = (
        res.body as { items: { id: string; status: string; supersedes: string | null }[] }
      ).items;
      if (items[0]) return items[0];
    }
    return undefined;
  };

  it("食い違いに「新しい方に合わせる」と答えると、Hub がその場で古い方を置き換える", async () => {
    const older = await mem("判断待ちにしてよいのは好みや方針の判断");
    const newer = await mem("判断は判断のカードだけで出す");
    const created = await post("/v1/memory-reviews", {
      kind: "conflict",
      scope: "global",
      title: "判断を作業待ちに出してよいか",
      why: "古い方はよい、新しい方はカードだけ",
      memory_ids: [older, newer],
      proposal: "判断はカード、作業だけを作業待ちで出す",
    });
    expect(created.status).toBe(201);
    const id = (created.body as { id: string }).id;
    const answered = await post(`/v1/memory-reviews/${id}/answer`, { choice: "newer" });
    expect(answered.status).toBe(200);
    expect((answered.body as { status: string }).status).toBe("applied");
    expect((await memStatus(older))?.status).toBe("superseded");
    expect((await memStatus(newer))?.supersedes).toBe(older);
    // 答え済みには二度答えられない
    expect((await post(`/v1/memory-reviews/${id}/answer`, { choice: "keep" })).status).toBe(400);
  });

  it("古くなった記憶は1件で作り、「消す」で deleted にし、「残す」で記憶はそのままで閉じる", async () => {
    const stale = await mem("人間は日中 win-a の前にいないので触れない");
    const other = await mem("別の記憶");
    const make = (memory_ids: string[]) =>
      post("/v1/memory-reviews", {
        kind: "stale",
        scope: "global",
        title: "win-a にだけ当てはめていた日中の決まり",
        why: "日中触れないのは他のマシンも同じという決まりが別にできた",
        memory_ids,
      });
    expect((await make([stale, other])).status).toBe(400);
    const created = await make([stale]);
    expect(created.status).toBe(201);
    expect((created.body as { kind: string }).kind).toBe("stale");
    const id = (created.body as { id: string }).id;
    // 選べるのは消す・残す・自分で書く
    expect((await post(`/v1/memory-reviews/${id}/answer`, { choice: "merge" })).status).toBe(400);
    const removed = await post(`/v1/memory-reviews/${id}/answer`, { choice: "delete" });
    expect(removed.status).toBe(200);
    expect((removed.body as { status: string }).status).toBe("applied");
    expect((await memStatus(stale))?.status).toBe("deleted");
    expect((await memStatus(other))?.status).toBe("active");

    const kept = (await make([other]).then((r) => r.body)) as { id: string };
    const res = await post(`/v1/memory-reviews/${kept.id}/answer`, { choice: "keep" });
    expect((res.body as { status: string; choice: string }).status).toBe("applied");
    expect((await memStatus(other))?.status).toBe("active");
    const open = await req("/v1/memory-reviews?status=open");
    expect((open.body as { items: { id: string }[] }).items.map((r) => r.id)).not.toContain(
      kept.id,
    );
  });

  it("重なりは選んだ記憶をまとめた文に置き換え、中身の分からない記録は消す", async () => {
    const a = await mem("重なりA");
    const b = await mem("重なりB");
    const c = await mem("重なりC");
    const overlap = await post("/v1/memory-reviews", {
      kind: "overlap",
      scope: "global",
      title: "重なり",
      why: "同じこと",
      memory_ids: [a, b, c],
      proposal: "まとめた文",
    });
    const oid = (overlap.body as { id: string }).id;
    const res = await post(`/v1/memory-reviews/${oid}/answer`, {
      choice: "merge",
      selected_ids: [a, b],
    });
    expect(res.status).toBe(200);
    expect((await memStatus(a))?.status).toBe("superseded");
    expect((await memStatus(c))?.status).toBe("active");
    const search = await req(
      "/v1/memories?scope=global&q=%E3%81%BE%E3%81%A8%E3%82%81%E3%81%9F%E6%96%87",
    );
    expect((search.body as { items: { content: string }[] }).items[0]?.content).toBe("まとめた文");

    const x = await mem("はい");
    const empty = await post("/v1/memory-reviews", {
      kind: "empty",
      scope: "global",
      title: "中身が分からない",
      why: "元の話が無い",
      memory_ids: [x],
    });
    const eid = (empty.body as { id: string }).id;
    expect((await post(`/v1/memory-reviews/${eid}/answer`, { choice: "delete" })).status).toBe(200);
    expect((await memStatus(x))?.status).toBe("deleted");
    // 種類に無い選択肢は断る
    const y = await mem("それが最優先");
    const empty2 = await post("/v1/memory-reviews", {
      kind: "empty",
      scope: "global",
      title: "中身が分からない",
      why: "元の話が無い",
      memory_ids: [y],
    });
    const e2 = (empty2.body as { id: string }).id;
    expect((await post(`/v1/memory-reviews/${e2}/answer`, { choice: "newer" })).status).toBe(400);
  });

  it("整理役の読み (touch=false) は記憶を使ったことにしない", async () => {
    const id = await mem("整理役が読むだけの記憶");
    const lastUsed = async () =>
      (
        await env.DB.prepare("SELECT last_used_at FROM memories WHERE id = ?")
          .bind(id)
          .first<{ last_used_at: string | null }>()
      )?.last_used_at ?? null;
    await req(`/v1/memories?id=${id}&touch=false`);
    expect(await lastUsed()).toBeNull();
    await req(`/v1/memories?id=${id}`);
    expect(await lastUsed()).not.toBeNull();
  });

  it("自分で書くと記憶への指示は、Conductor の要対応を作らずに整理役を待つ", async () => {
    const mem1 = await mem("古い決まり");
    const m2 = await mem("新しい決まり");
    const created = await post("/v1/memory-reviews", {
      kind: "conflict",
      scope: "global",
      title: "決まりの食い違い",
      why: "逆のこと",
      memory_ids: [mem1, m2],
    });
    const id = (created.body as { id: string }).id;
    expect((await post(`/v1/memory-reviews/${id}/answer`, { choice: "free" })).status).toBe(400);
    const res = await post(`/v1/memory-reviews/${id}/answer`, {
      choice: "free",
      instruction: "両方とももう古いので外して",
    });
    const review = res.body as { status: string; agenda_id: string | null };
    expect(review.status).toBe("answered");
    expect(review.agenda_id).toBeNull();
    expect((await memStatus(mem1))?.status).toBe("active");
    const agenda = await req("/v1/agenda?status=open");
    expect(
      (agenda.body as { items: { content: string }[] }).items.some((a) =>
        a.content.includes("両方とももう古いので外して"),
      ),
    ).toBe(false);
    const applied = await post(`/v1/memory-reviews/${id}/applied`, {});
    expect((applied.body as { status: string }).status).toBe("applied");

    const inst = await post(`/v1/memories/${m2}/instruction`, { text: "〇〇の記憶とまとめて" });
    expect(inst.status).toBe(201);
    expect(inst.body).toMatchObject({
      kind: "instruction",
      status: "answered",
      memory_ids: [m2],
      agenda_id: null,
    });
    const open = await req("/v1/memory-reviews?status=answered");
    expect((open.body as { items: { id: string }[] }).items.length).toBeGreaterThan(0);
  });

  it("Console の RPC で記憶と見直しを引き、答えと指示は /v1 と同じ直しになる", async () => {
    const svc = createConsoleService(env.DB);
    const older = await mem("Console から見る古い決まり");
    const newer = await mem("Console から見る新しい決まり");
    const created = await post("/v1/memory-reviews", {
      kind: "conflict",
      scope: "global",
      title: "Console の食い違い",
      why: "逆のこと",
      memory_ids: [older, newer],
    });
    const id = (created.body as { id: string }).id;
    const before = await svc.snapshot();
    const data = await svc.memoryData();
    const review = data.reviews.find((r) => r.id === id);
    expect(review).toMatchObject({ kind: "conflict", memory_ids: [older, newer] });
    expect(data.memories.some((m) => m.id === older && m.status === "active")).toBe(true);
    // 指示の項目は答え済みで作られるので、見直しの一覧には出ない
    expect(
      data.reviews.some((r) => r.kind !== "conflict" && r.kind !== "overlap" && r.kind !== "empty"),
    ).toBe(false);
    expect(before.memory_review_count).toBe(
      ((await req("/v1/memory-reviews?status=open")).body as { items: unknown[] }).items.length,
    );

    expect(await svc.answerMemoryReview(id, { choice: "older" })).toEqual({ ok: true });
    expect((await memStatus(newer))?.status).toBe("superseded");
    expect((await memStatus(older))?.supersedes).toBe(newer);
    expect((await svc.snapshot()).memory_review_count).toBe((before.memory_review_count ?? 0) - 1);
    const after = await svc.memoryData();
    expect(after.reviews.some((r) => r.id === id)).toBe(false);
    expect(after.memories.find((m) => m.id === newer)?.status).toBe("superseded");
    await expect(svc.answerMemoryReview(id, { choice: "keep" })).rejects.toThrow();

    expect(await svc.memoryInstruction(older, "もう古いので外して")).toEqual({ ok: true });
    const answered = await req("/v1/memory-reviews?status=answered");
    const inst = (
      answered.body as { items: { kind: string; memory_ids: string[]; instruction: string }[] }
    ).items.find((r) => r.kind === "instruction" && r.memory_ids[0] === older);
    expect(inst?.instruction).toBe("もう古いので外して");
  });

  it("Console の RPC で記憶を足して消し、整理役を待つ指示は answered の間だけ waiting に出る", async () => {
    const svc = createConsoleService(env.DB);
    const { id } = await svc.addMemory({
      content: "Console で足した決まり",
      kind: "decision",
      scope: "global",
    });
    const added = await req(`/v1/memories?id=${id}&status=active`);
    expect((added.body as { items: unknown[] }).items[0]).toMatchObject({
      id,
      kind: "decision",
      scope: "global",
      source: "console",
      source_kind: "human",
    });
    expect((await svc.memoryData()).memories.some((m) => m.id === id)).toBe(true);
    await expect(
      svc.addMemory({ content: "種類が違う", kind: "rule" as never, scope: "global" }),
    ).rejects.toThrow();

    await svc.memoryInstruction(id, "ほかの決まりとまとめて");
    const waiting = (await svc.memoryData()).waiting ?? [];
    const item = waiting.find((w) => w.memory_ids[0] === id);
    expect(item).toMatchObject({ kind: "instruction", instruction: "ほかの決まりとまとめて" });
    expect(await post(`/v1/memory-reviews/${item?.id}/applied`, {})).toMatchObject({
      status: 200,
    });
    expect(((await svc.memoryData()).waiting ?? []).some((w) => w.id === item?.id)).toBe(false);

    expect(await svc.deleteMemory(id)).toEqual({ ok: true });
    expect((await memStatus(id))?.status).toBe("deleted");
    expect((await svc.memoryData()).memories.some((m) => m.id === id)).toBe(false);
    await expect(svc.deleteMemory("mem_0000000000000000")).rejects.toThrow();
  });

  it("memoryData は直近の organizer_run (trigger・直した件数・見直しの件数) と、その後に足した記憶の数と、置き換え済みの change_reason を返す", async () => {
    const svc = createConsoleService(env.DB);
    const runAt = "2099-01-01T00:00:00.000Z";
    await env.DB.prepare(
      "INSERT INTO artifacts (id, task_id, lease_id, kind, ref, state, data, created_at, updated_at) VALUES ('art_org_test', NULL, NULL, 'organizer_run', 'organizer:2099-01-01T09:00', NULL, ?, ?, ?)",
    )
      .bind(
        JSON.stringify({
          trigger: "daily",
          changed: [{ action: "merge" }, { action: "stale" }],
          reviews: [{ id: "mrv_x", kind: "conflict" }],
        }),
        runAt,
        runAt,
      )
      .run();
    const before = await post("/v1/memories", {
      scope: "global",
      kind: "fact",
      content: "整理より前に足した記憶 (数えない)",
      source: "doc:test",
      source_kind: "system",
    });
    expect(before.status).toBe(201);
    // created_at を整理の後にずらす (足した時刻が「前回より後」の判定の正)
    const { id: addedId } = await svc.addMemory({
      content: "整理の後に足した記憶",
      kind: "decision",
      scope: "global",
    });
    await env.DB.prepare("UPDATE memories SET created_at = ? WHERE id = ?")
      .bind("2099-01-01T01:00:00.000Z", addedId)
      .run();
    await env.DB.prepare("UPDATE memories SET created_at = ? WHERE id = ?")
      .bind("2026-12-04T01:00:00.000Z", (before.body as { id: string }).id)
      .run();
    const data = await svc.memoryData();
    expect(data.organizer).toMatchObject({
      last_run_at: runAt,
      trigger: "daily",
      changed: 2,
      reviews: 1,
      added_since: 1,
    });
    const replacedId = (
      (
        await post("/v1/memories", {
          scope: "global",
          kind: "fact",
          content: "理由つきで置き換えられる記憶",
          source: "doc:test",
          source_kind: "system",
        })
      ).body as { id: string }
    ).id;
    await post(`/v1/memories/${replacedId}/supersede`, {
      scope: "global",
      kind: "fact",
      content: "置き換えた先の記憶",
      source: "doc:test",
      source_kind: "system",
      reason: "後の決まりに合わせた",
    });
    const after = await svc.memoryData();
    expect(after.memories.find((m) => m.id === replacedId)?.change_reason).toBe(
      "後の決まりに合わせた",
    );
    // runDreaming はその場の ref (時刻つき) で洗い出す
    const run = await svc.runDreaming();
    expect(run.ref).toMatch(/^dreaming:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  });
});

describe("Hub は動きを変える値を補わない (付け忘れは 400 と欠けた項目の名前)", () => {
  type ErrorBody = { error: { code: string; message: string; details: Record<string, unknown> } };
  const expect400 = (res: { status: number; body: unknown }, names: string[]) => {
    expect(res.status).toBe(400);
    const err = (res.body as ErrorBody).error;
    expect(err.code).toBe("validation_failed");
    for (const name of names) expect(err.message).toContain(name);
  };

  it("projects: repo・config・status と config の branch_policy・default_requires は必須", async () => {
    expect400(await put("/v1/projects/nodef", { name: "n" }), ["repo", "config", "status"]);
    expect400(
      await put("/v1/projects/nodef", projectBody("n", null, { config: { default_requires: [] } })),
      ["config.branch_policy"],
    );
    expect400(
      await put(
        "/v1/projects/nodef",
        projectBody("n", null, { config: { branch_policy: { mode: "direct", base: "main" } } }),
      ),
      ["config.default_requires"],
    );
    expect400(await post("/v1/projects", { name: "n", repo: "sample-team/nodef" }), ["config"]);
    // 何も書かれていない行は作られていない
    expect((await req("/v1/projects/nodef")).status).toBe(404);
    const ok = await put(
      "/v1/projects/nodef",
      projectBody("n", null, {
        config: { ...PROJECT_CONFIG, branch_policy: { mode: "direct", base: "trunk" } },
      }),
    );
    expect(ok.status).toBe(200);
    expect((ok.body as { config: unknown }).config).toEqual({
      branch_policy: { mode: "direct", base: "trunk" },
      default_requires: [],
    });
  });

  it("agents: pool_id・needs・abilities・max_concurrency・config・enabled と kind ごとの config の鍵は必須", async () => {
    expect400(await put("/v1/agents/nodef", { kind: "claude", name: "n" }), [
      "pool_id",
      "needs",
      "abilities",
      "max_concurrency",
      "config",
      "enabled",
      "sort_order",
    ]);
    const body = {
      kind: "claude",
      name: "n",
      pool_id: null,
      needs: ["tool:claude"],
      abilities: ["coding"],
      max_concurrency: null,
      config: {},
      enabled: true,
      sort_order: 10,
    };
    expect400(await put("/v1/agents/nodef", { ...body, kind: "unknown-kind" }), ["kind"]);
    expect((await req("/v1/agents/nodef")).status).toBe(404);
    expect((await put("/v1/agents/nodef", body)).status).toBe(200);
  });

  it("pools: 新しく作るときは capacity・paused_until・description が要り、既にある pool は渡した項目だけを変える", async () => {
    expect400(await put("/v1/pools/nodef", {}), ["capacity", "paused_until", "description"]);
    expect(
      (await put("/v1/pools/nodef", { capacity: null, paused_until: null, description: "x" }))
        .status,
    ).toBe(200);
    const kept = await put("/v1/pools/nodef", { description: "更新" });
    expect(kept.status).toBe(200);
    expect(kept.body).toMatchObject({ capacity: null, paused_until: null, description: "更新" });
  });

  it("memories: source_kind は必須 (source から推し量らない)", async () => {
    expect400(
      await post("/v1/memories", { scope: "global", kind: "fact", content: "x", source: "user" }),
      ["source_kind"],
    );
  });

  it("muse-keys: name は必須", async () => {
    expect400(await post("/v1/muse-keys", { hosts: ["mac-a"] }), ["name"]);
  });

  it("候補と lease: requires を渡さないときはプロジェクトの default_requires を使い、無ければ断る", async () => {
    expect400(await req("/v1/candidates"), ["requires"]);
    // 移行前の行のように default_requires が無いプロジェクトは、補わずに断る
    await env.DB.prepare(
      "INSERT INTO projects (id, name, repo, config, status, created_at, updated_at) VALUES ('noreq', 'n', NULL, ?, 'active', '2026-01-01', '2026-01-01')",
    )
      .bind(JSON.stringify({ branch_policy: { mode: "pr", base: "main" } }))
      .run();
    expect400(await req("/v1/candidates?project_id=noreq"), ["default_requires"]);
    expect400(await post("/v1/leases", { project_id: "noreq" }), ["default_requires"]);
    // requires= (空) は「条件なし」の明示として通る
    expect((await req("/v1/candidates?requires=")).status).toBe(200);
  });
});
