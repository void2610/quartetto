import { Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createConsoleService } from "../src/console-service.js";
import type { Env } from "../src/env.js";
import { applyMigrations } from "./read-cost.js";

const app = createApp();
const mf = new Miniflare({
  modules: true,
  script: "export default {}",
  d1Databases: { DB: "worker-instructions" },
});
let env: Env;
const ts = "2026-01-01T00:00:00.000Z";
beforeAll(async () => {
  const db = await mf.getD1Database("DB");
  await applyMigrations(db);
  env = {
    DB: db,
    HUB_TOKEN: "operator",
    START_REQUEST_TOKEN: "submit",
    START_RUNNER_HOST: "mac-a",
  };
  await db
    .prepare(
      "INSERT INTO projects(id,name,created_at,updated_at,status,sort_order) VALUES ('test','test',?,?,'active',1)",
    )
    .bind(ts, ts)
    .run();
});
afterAll(() => mf.dispose());

async function api(
  path: string,
  body?: unknown,
  method = body ? "POST" : "GET",
  token = "operator",
) {
  const res = await app.request(
    `/v1/${path}`,
    {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "same",
      },
      body: JSON.stringify(body),
    },
    env,
  );
  return { status: res.status, body: JSON.parse(await res.text()) };
}

async function worker(n: number, kind = "codex") {
  const agent = `worker-${n}`;
  const suffix = n.toString(16).padStart(16, "0");
  const lease = `lse_${suffix}`;
  const task_id = `tsk_${suffix}`;
  const db = env.DB;
  await db.batch([
    db
      .prepare(
        "INSERT INTO agents(id,kind,name,pool_id,needs,abilities,config,enabled,sort_order,created_at,updated_at) VALUES (?,?,?,NULL,'[]','[]','{}',1,10,?,?)",
      )
      .bind(agent, kind, agent, ts, ts),
    db
      .prepare(
        "INSERT INTO tasks (id,project_id,title,status,notes,data,created_at,updated_at) VALUES (?,'test','task','open','','{}',?,?)",
      )
      .bind(task_id, ts, ts),
    db
      .prepare(
        "INSERT INTO leases (id,agent_id,project_id,task_id,status,acquired_at,updated_at) VALUES (?,?,'test',?,'active',?,?)",
      )
      .bind(lease, agent, task_id, ts, ts),
  ]);
  const path = `leases/${lease}`;
  const base = `${path}/instructions`;
  const input = { task_id, text: "追加の条件", request_id: `instruction-${n}` };
  const submit = (body: unknown = input) => api(base, body);
  const claim = (turn_ended = true) => api(`${base}/claim`, { task_id, turn_ended });
  const result = (delivery_id: string, state = "delivered") =>
    api(`${base}/result`, { task_id, delivery_id, state });
  const seal = (revision: number) => api(`${base}/seal`, { task_id, revision });
  const current = async () => (await api(path)).body;
  const list = async () => (await api(base)).body.items;
  return { path, lease, task_id, input, base, submit, claim, result, seal, current, list };
}

it.each([true, false])(
  "互換 API の指示は起動した CLI の入力方法に従う (live_input=%s)",
  async (live) => {
    const a = await worker(live ? 101 : 102, "claude-api");
    const ref = { run_dir: "/work", ...(live ? { live_input: true } : {}) };
    await env.DB.prepare("UPDATE leases SET external_ref=? WHERE id=?")
      .bind(JSON.stringify(ref), a.lease)
      .run();
    expect((await a.submit()).body.timing).toBe(live ? "midway" : "after_turn");
    const during = (await a.claim(false)).body.item;
    if (!live) expect(during).toBeNull();
    expect(live ? during : (await a.claim(true)).body.item).toMatchObject({
      request_id: a.input.request_id,
    });
  },
);

it("起動前の追加指示は実際の入力方法に合わせ、引き渡した履歴は変更しない", async () => {
  const a = await worker(128);
  expect((await a.submit()).body.timing).toBe("midway");
  const patch = (ref: Record<string, unknown>) => api(a.path, { external_ref_patch: ref }, "PATCH");
  expect((await patch({ run_dir: "/work" })).status).toBe(200);
  expect((await a.submit()).body.timing).toBe("after_turn");
  expect((await a.claim(false)).body.item).toBeNull();
  const first = (await a.claim()).body.item;
  await a.result(first.delivery_id);
  await a.submit({ ...a.input, request_id: "next-128" });
  await patch({ live_input: true });
  expect(await a.list()).toMatchObject([
    { state: "queued", timing: "midway" },
    { state: "delivered", timing: "after_turn" },
  ]);
  expect((await a.claim(false)).body.item.request_id).toBe("next-128");
});

it("同じ ID の同時送信・取得・受領報告は一度だけ通り、次のターンまでは待機する", async () => {
  const a = await worker(1);
  await env.DB.prepare("UPDATE leases SET external_ref=? WHERE id=?")
    .bind(JSON.stringify({ run_dir: "/old" }), a.lease)
    .run();
  const b = await worker(2, "claude");
  const sent = await Promise.all([a.submit(), a.submit()]);
  expect(sent[0]?.body).toMatchObject({ ...a.input, timing: "after_turn", state: "queued" });
  expect(sent[1]).toEqual(sent[0]);
  expect((await api(a.base, a.input, "POST", "submit")).status).toBe(401);
  expect((await a.submit({ ...a.input, text: "違う条件" })).status).toBe(409);
  expect((await b.submit({ ...a.input, task_id: b.task_id })).status).toBe(409);
  expect((await b.submit(a.input)).status).toBe(409);
  expect((await b.submit({ ...a.input, request_id: "wrong-task" })).status).toBe(404);
  expect((await a.claim(false)).body.item).toBeNull();
  expect(await a.current()).toMatchObject({ instruction_pending: 1, instruction_revision: 1 });
  expect((await a.seal(1)).status).toBe(409);
  expect((await api(`${a.path}/release`, { reason: "closed" })).status).toBe(409);
  expect((await api(a.path, { task_id: b.task_id }, "PATCH")).status).toBe(409);
  const claims = await Promise.all([a.claim(), a.claim()]);
  const items = claims.map((x) => x.body.item).filter(Boolean);
  expect(items).toHaveLength(1);
  const id = items[0].delivery_id;
  expect((await a.list())[0]).not.toHaveProperty("delivery_id");
  expect((await b.result(id)).status).toBe(409);
  expect((await a.result(id)).body.state).toBe("delivered");
  expect((await a.result(id)).body.state).toBe("delivered");
  expect((await a.result(id, "failed")).status).toBe(409);
  expect((await a.submit()).body.state).toBe("delivered");
  expect((await a.claim()).body.item).toBeNull();
  expect(await a.current()).toMatchObject({ instruction_pending: 0, instruction_revision: 3 });
  expect((await a.seal(0)).status).toBe(409);
  expect((await a.seal(3)).status).toBe(200);
  expect((await a.submit({ ...a.input, request_id: "late" })).status).toBe(409);
  expect((await b.submit()).body.timing).toBe("midway");
  expect((await b.claim(false)).body.item.state).toBe("sending");
});

it("受け渡しの途中で応答を失っても同じ指示を再配送せず、順番を守る", async () => {
  const w = await worker(3);
  await w.submit();
  await w.submit({ ...w.input, request_id: "second", text: "次の指示" });
  const first = (await w.claim()).body.item;
  expect(first.request_id).toBe(w.input.request_id);
  expect((await w.claim()).body.item).toBeNull();
  await env.DB.prepare("UPDATE worker_instructions SET updated_at=? WHERE delivery_id=?")
    .bind(ts, first.delivery_id)
    .run();
  const second = (await w.claim()).body.item;
  expect(second.request_id).toBe("second");
  expect((await w.result(first.delivery_id)).status).toBe(409);
  expect((await w.result(second.delivery_id, "failed")).status).toBe(200);
  expect(await w.list()).toMatchObject([{ state: "failed" }, { state: "unknown" }]);
  expect((await w.current()).instruction_pending).toBe(0);
});

it("取り消した作業の送信待ちは失敗、送信中は未確認になる", async () => {
  const w = await worker(4);
  await w.submit();
  await w.claim();
  await w.submit({ ...w.input, request_id: "cancel-next" });
  await env.DB.prepare("UPDATE tasks SET status='cancelled' WHERE id=?").bind(w.task_id).run();
  expect(await w.list()).toMatchObject([{ state: "failed" }, { state: "unknown" }]);
  expect((await w.current()).instruction_pending).toBe(0);
  expect((await w.submit({ ...w.input, request_id: "cancel-late" })).status).toBe(409);
  expect((await w.claim()).body.item).toBeNull();
  const x = await worker(5);
  await x.submit();
  expect((await api(`${x.path}/release`, { reason: "cancelled" })).status).toBe(200);
  expect(await x.list()).toMatchObject([{ state: "failed" }]);
});

it("終了確定と追加指示が競合しても片方だけを受ける", async () => {
  const w = await worker(6);
  const pair = await Promise.all([w.submit(), w.seal(0)]);
  expect(pair.map((x) => x.status).sort()).toEqual([200, 409]);
  const row = await w.current();
  expect(row.instruction_closed).toBe(row.instruction_pending === 0);
});

it("Console の担当には選んだ提供先の ID を渡し、鍵や接続先の設定は含めない", async () => {
  const a = await worker(103, "claude-api");
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO providers(id,name,auth_env,api_key_file,base_url,enabled,sort_order,created_at,updated_at) VALUES('sample','Sample','ANTHROPIC_AUTH_TOKEN','sample-key','https://example.invalid',1,1,?,?)",
    ).bind(ts, ts),
    env.DB.prepare("UPDATE leases SET provider_id='sample' WHERE id=?").bind(a.lease),
  ]);
  const service = createConsoleService(env.DB, { notifyInbox: async () => {} });
  const detail = await service.task(a.task_id);
  expect(detail.leases[0]?.provider_id).toBe("sample");
  expect(JSON.stringify(detail)).not.toMatch(/example\.invalid|sample-key/);
});

it("Console の指示は同じ送信履歴に残り、宛先・状態を偽装できない", async () => {
  const a = await worker(81);
  const b = await worker(82);
  let calls = 0;
  const service = createConsoleService(env.DB, {
    notifyInbox: async () => {
      calls++;
    },
  });
  const input = { ...a.input, lease_id: a.lease };
  const submit = service.submitWorkerInstruction;
  await expect(submit({ ...input, task_id: b.task_id })).rejects.toThrow();
  await expect(submit({ ...input, lease_id: null } as never)).rejects.toThrow();
  await expect(submit({ ...input, state: "delivered" } as never)).rejects.toThrow();
  expect(calls).toBe(0);
  const item = await submit(input);
  expect(calls).toBe(1);
  expect((await a.submit()).body).toEqual(item);
  expect((await service.task(b.task_id)).instructions).toEqual([]);
  const claimed = (await a.claim()).body.item;
  const sending = await service.task(a.task_id);
  expect(sending.instructions).toMatchObject([{ ...input, state: "sending" }]);
  expect(sending.instructions?.[0]).not.toHaveProperty("delivery_id");
  expect(sending.leases[0]?.instruction_closed).toBe(false);
  await a.result(claimed.delivery_id);
  await a.seal(3);
  expect(await service.task(a.task_id)).toMatchObject({
    instructions: [{ ...input, state: "delivered" }],
    leases: [{ instruction_closed: true }],
  });
  await expect(submit({ ...input, request_id: "after-finish" })).rejects.toThrow();
  expect((await submit(input)).state).toBe("delivered");
});

it("応答が長い会話は受領待ちのまま次の指示を送れ、配送 ID は所有者だけが照会する", async () => {
  const a = await worker(120);
  const b = await worker(121);
  const claim = (task_id = a.task_id, mode = "1") =>
    api(`${a.base}/claim?receipts=${mode}`, { task_id, turn_ended: true });
  await a.submit();
  const first = (await claim()).body.item;
  const key = first.delivery_id;
  expect((await a.result(key, "sending")).body.state).toBe("sending");
  expect((await a.result(key, "sending")).body.state).toBe("sending");
  await env.DB.prepare("UPDATE worker_instructions SET updated_at=? WHERE delivery_id=?")
    .bind(ts, key)
    .run();
  await a.submit({ ...a.input, request_id: "new-condition", text: "次の条件" });
  expect((await claim(b.task_id)).status).toBe(409);
  expect((await claim(a.task_id, "only")).body).toEqual({ item: null, receipts: [key] });
  const next = (await claim()).body.item;
  expect(next.request_id).toBe("new-condition");
  expect((await a.result(next.delivery_id)).status).toBe(200);
  expect((await a.current()).instruction_pending).toBe(1);
  expect((await a.seal((await a.current()).instruction_revision)).status).toBe(409);
  expect((await claim()).body).toEqual({ item: null, receipts: [key] });
  expect(JSON.stringify(await a.list())).not.toContain(key);
  expect((await a.result(key)).body.state).toBe("delivered");
  expect((await claim()).body).toEqual({ item: null, receipts: [] });
  expect((await a.current()).instruction_pending).toBe(0);
});

it("次ターンで再開した配送実績を保存し、受領の再送でも維持する", async () => {
  const a = await worker(124, "antigravity");
  await env.DB.prepare("UPDATE leases SET external_ref=? WHERE id=?")
    .bind(JSON.stringify({ run_dir: "/work", live_input: true }), a.lease)
    .run();
  expect((await a.submit()).body).toMatchObject({ timing: "midway" });
  const { delivery_id } = (await a.claim(false)).body.item;
  const body = { task_id: a.task_id, delivery_id, state: "delivered", timing: "after_turn" };
  expect(await api(`${a.base}/result`, body)).toMatchObject({
    status: 200,
    body: { state: "delivered", timing: "after_turn" },
  });
  expect(await api(`${a.base}/result`, body)).toMatchObject({
    status: 200,
    body: { state: "delivered", timing: "after_turn" },
  });
  expect(await a.list()).toMatchObject([{ state: "delivered", timing: "after_turn" }]);
});
