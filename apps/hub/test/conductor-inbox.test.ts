import { beforeEach, expect, it } from "vitest";
import { rememberWait } from "../src/conductor-monitor.js";
import { getConsoleMessage, messageActions } from "../src/console-conversation.js";
import { call, env } from "./runner-fixture.js";

const monitor = { owner: "monitor-a" };
const reader = { owner: "session-a" };
const receive = async () => (await call("conductor/inbox/receive", reader)).body;
const ack = (seq: number, outcome = "delivered") =>
  call("conductor/inbox/ack", { ...reader, receipts: [{ seq, outcome }] });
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
