import { Miniflare } from "miniflare";
import { beforeEach, expect, it } from "vitest";
import { readCheckpoint } from "../src/conductor-monitor.js";
import { rememberWait } from "../src/conductor-monitor.js";
import { getConsoleMessage, messageActions } from "../src/console-conversation.js";
import { applyMigrations } from "./read-cost.js";
import { call, env } from "./runner-fixture.js";

const monitor = { owner: "monitor-a" };
it("既存の Hub は導入時点の最新イベントから監視し、再取得で未処理の分を飛ばさない", async () => {
  const mf = new Miniflare({
    modules: true,
    script: "export default {}",
    d1Databases: { DB: "upgrade" },
  });
  try {
    const db = await mf.getD1Database("DB");
    await applyMigrations(db, (name) => name < "0060");
    const add = () =>
      db
        .prepare("INSERT INTO events(type,created_at) VALUES('test','2026-01-01') RETURNING seq")
        .first<number>("seq");
    const cursor = await add();
    await applyMigrations(db, (name) => name.startsWith("0060_"));
    expect((await readCheckpoint(db, monitor.owner)).cursor).toBe(cursor);
    await add();
    expect((await readCheckpoint(db, monitor.owner)).cursor).toBe(cursor);
  } finally {
    await mf.dispose();
  }
});
const reader = { owner: "session-a" };
const receive = async () => (await call("conductor/inbox/receive", reader)).body;
const ack = (seq: number, outcome = "delivered") =>
  call("conductor/inbox/ack", { ...reader, receipts: [{ seq, outcome }] });

it("セッションの共通 API から投稿した会話と稼働状態を Console でも取得できる", async () => {
  const input = await call("conductor/session/input", {
    source: "chat",
    text: "作業を続けてください",
  });
  expect(input.status).toBe(201);
  const turn_id = "turn-1";
  const output = await call("conductor/session/output", {
    in_reply_to: input.body.id,
    turn_id,
    text: "続けます",
  });
  expect(output.status).toBe(201);
  expect((await call("conductor/session/output/finalize", { turn_id })).body).toEqual({
    finalized: true,
  });
  const state = { state: "idle", session_id: "test-session" };
  expect((await call("conductor/session/state", state, "hub", "PUT")).body).toMatchObject(state);
  const history = (await call("conductor/session/history")).body;
  expect(history).toEqual((await call("console/conversation")).body);
  expect(history.conductor).toMatchObject(state);
  expect(JSON.stringify(history.items)).toContain(output.body.id);
  expect(JSON.stringify(history.items)).toContain(input.body.id);
  expect((await receive()).items).toEqual([]);
});
const sample = {
  kind: "worker",
  ref: "lease-1",
  action: "needs_input",
  text: "確認",
  category: "attention",
  count: 1,
  firstAt: 1,
  lastAt: 1,
  replaceRef: true,
};
const publish = async (body: Record<string, unknown> = {}) => {
  const { cursor, version } = (await call("monitor/claim", monitor)).body;
  const response = await call("monitor/checkpoint", {
    ...monitor,
    cursor,
    version,
    snapshot: { seen: ["first"] },
    notices: [sample],
    resolved: [],
    ...body,
  });
  if (response.status === 400) throw new Error(JSON.stringify(response.body));
  return response;
};
beforeEach(async () => {
  await env.DB.batch(
    [
      "DELETE FROM conductor_inbox",
      "DELETE FROM conductor_owners",
      "DELETE FROM conductor_primary_waits",
    ].map((sql) => env.DB.prepare(sql)),
  );
  expect((await call("monitor/claim", monitor)).status).toBe(200);
});

it("監視と会話の所有者を分け、期限切れの担当は通知を変更できない", async () => {
  expect((await call("monitor/claim", reader)).status).toBe(409);
  expect((await publish()).status).toBe(200);
  const { items } = await receive();
  expect(items[0].notice).toEqual(sample);
  expect((await call("conductor/inbox/receive", monitor)).status).toBe(409);
  await env.DB.prepare("UPDATE conductor_owners SET expires_at=0").run();
  expect((await call("monitor/renew", monitor)).status).toBe(409);
  expect((await call("monitor/claim", reader)).body.snapshot.seen).toEqual(["first"]);
  expect((await ack(items[0].seq)).status).toBe(409);
  expect((await call("conductor/inbox/receive", monitor)).body.items).toEqual(items);
  expect((await call("monitor/claim", monitor, "dot")).status).not.toBe(200);
  expect((await call("conductor/inbox/receive", reader, "relay")).status).not.toBe(200);
});

it("空の受信箱でも残り時間を返し、短時間に繰り返し受信するときは担当を更新しない", async () => {
  expect(await receive()).toMatchObject({ items: [], more: false, remaining_seconds: 90 });
  const change = async (seconds: number) =>
    env.DB.prepare("UPDATE conductor_owners SET expires_at=unixepoch()+? WHERE role='reader'")
      .bind(seconds)
      .run();
  await change(75);
  const current = await receive();
  expect(current.remaining_seconds).toBeGreaterThan(60);
  expect(current.remaining_seconds).toBeLessThan(80);
  await change(45);
  expect((await receive()).remaining_seconds).toBe(90);
});

it("通知が 50 件を超えても連番で最後まで読め、読んだだけでは消えない", async () => {
  const notices = Array.from({ length: 101 }, (_, i) => ({ ...sample, ref: `lease-${i}` }));
  expect((await publish({ notices })).status).toBe(200);
  let after = 0;
  const seqs = new Set<number>();
  for (const size of [50, 50, 1]) {
    const page = (await call("conductor/inbox/receive", { ...reader, after: after || undefined }))
      .body;
    expect(page.items).toHaveLength(size);
    expect(page.more).toBe(size === 50);
    for (const item of page.items) {
      expect(item.seq).toBeGreaterThan(after);
      seqs.add(item.seq);
      after = item.seq;
    }
  }
  expect(seqs.size).toBe(101);
  expect((await receive()).items[0].seq).toBe([...seqs][0]);
});

it("カーソルを通知と一括で保存し、古い版や差し替え前の受領では消さない", async () => {
  const event = await env.DB.prepare(
    "INSERT INTO events(type,created_at) VALUES('test','2026-01-01')",
  ).run();
  const cursor = event.meta.last_row_id;
  const { version } = (await call("monitor/claim", monitor)).body;
  expect((await publish({ cursor })).status).toBe(200);
  const first = (await receive()).items[0];
  expect((await publish({ version, cursor, notices: [{ ...sample, text: "古い" }] })).status).toBe(
    409,
  );
  expect((await publish({ cursor: cursor + 1 })).status).toBe(409);
  expect((await publish({ cursor: 0 })).status).toBe(409);
  expect((await receive()).items).toEqual([first]);
  expect((await publish({ notices: [{ ...sample, action: "finished" }] })).status).toBe(200);
  expect((await ack(first.seq)).body.acknowledged).toBe(0);
  const second = (await receive()).items[0];
  expect(second.notice.action).toBe("finished");
  expect((await ack(second.seq)).body.acknowledged).toBe(1);
  expect((await ack(second.seq)).body.acknowledged).toBe(0);
  expect((await call("monitor/claim", monitor)).body.cursor).toBe(cursor);
});

it("Console の発言を一度だけ登録し、会話で確認できるまで残す", async () => {
  const { id } = await messageActions(env.DB).postMessage({
    action: "note",
    text: "内容を確認してください",
  });
  const route = `monitor/messages/${id}`;
  expect((await call(route, reader)).status).toBe(409);
  expect((await getConsoleMessage(env.DB, id))?.picked_at).toBeNull();
  const responses = await Promise.all([call(route, monitor), call(route, monitor)]);
  expect(responses.filter((r) => r.body.accepted)).toHaveLength(1);
  const message = await getConsoleMessage(env.DB, id);
  expect(message?.picked_at).toBeTruthy();
  expect(message?.delivered_at).toBeNull();
  const { items } = await receive();
  expect(items[0].message.id).toBe(id);
  expect((await ack(items[0].seq, "dismissed")).body.acknowledged).toBe(0);
  expect((await receive()).items).toEqual(items);
  expect((await ack(items[0].seq)).body.acknowledged).toBe(1);
  expect((await getConsoleMessage(env.DB, id))?.delivered_at).toBeTruthy();
  expect((await receive()).items).toEqual([]);
});

it.each(["check", "stop"] as const)(
  "自動応答・取り込み・通知を一度に確定する %s",
  async (action) => {
    const task = (await call("tasks", { project_id: "quartetto", title: "確認" })).body;
    const { id } = await messageActions(env.DB).postMessage({ action, ref: task.id });
    const route = `monitor/messages/${id}`;
    expect((await call(route, monitor)).status).toBe(400);
    const post = () => call(route, { ...monitor, reply: "確認しました", note: "結果" });
    await Promise.all([post(), post()]);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM console_replies WHERE in_reply_to=?")
        .bind(id)
        .first("n"),
    ).toBe(1);
    expect(!!(await getConsoleMessage(env.DB, id))?.delivered_at).toBe(action === "check");
    const items = (await receive()).items;
    expect(items).toHaveLength(1);
    expect(items[0].note).toBe("結果");
    await ack(items[0].seq, "failed");
    const m = await getConsoleMessage(env.DB, id);
    expect(!!m?.delivery_failed_at).toBe(action === "stop");
  },
);

it("監視中に更新したプライマリの待機条件を古い回の結果で消さない", async () => {
  const task = (await call("tasks", { project_id: "quartetto", title: "待機" })).body;
  await rememberWait(env.DB, task.id, task.project_id);
  const old = (await call("monitor/claim", monitor)).body.waits[task.id];
  await rememberWait(env.DB, task.id, task.project_id, ["coding"]);
  expect((await publish({ resolved: [{ task_id: task.id, since: old.since }] })).status).toBe(200);
  const next = (await call("monitor/claim", monitor)).body.waits[task.id];
  expect(next.requires).toBe("coding");
  await publish({ resolved: [{ task_id: task.id, since: next.since }] });
  expect((await call("monitor/claim", monitor)).body.waits).toEqual({});
});
