import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { getConsoleMessage, messageActions } from "../src/console-conversation.js";
import { call, env, fakeMuse, input, withRunner } from "./runner-fixture.js";

const reader = { owner: "conversation" };
const receive = async () =>
  (await call("conductor/inbox/receive", reader)).body.items as {
    seq: number;
    notice?: { ref: string; action: string };
    message?: { id: string };
    note?: string;
  }[];

it("会話も外部 CLI もない見回りが現状確認に返信し、再起動中のイベントを一度だけ通知する", async () => {
  await withRunner(input, async ({ monitor }) => {
    const task = (await call("tasks", { project_id: "quartetto", title: "調査" })).body;
    const post = messageActions(env.DB).postMessage;
    const first = await post({ action: "note", text: "進み具合を確認してください" });
    const check = await post({ action: "check", ref: task.id });
    await monitor();
    expect((await getConsoleMessage(env.DB, first.id))?.delivered_at).toBeNull();
    expect((await getConsoleMessage(env.DB, check.id))?.delivered_at).toBeTruthy();
    expect(
      await env.DB.prepare("SELECT text FROM console_replies WHERE in_reply_to=?")
        .bind(check.id)
        .first("text"),
    ).toContain("稼働中の Worker はいません");
    const pending = await receive();
    const seq = pending.find((item) => item.message?.id === first.id)?.seq;
    expect(seq).toBeTruthy();
    await env.DB.prepare("INSERT INTO events(type,payload,created_at) VALUES('worker.status',?,?)")
      .bind(JSON.stringify({ source: "runner", state: "finished" }), new Date().toISOString())
      .run();
    await monitor();
    const notified = await receive();
    expect(notified.find((item) => item.message?.id === first.id)?.seq).toBe(seq);
    expect(notified.some((item) => item.notice?.action === "finished")).toBe(true);
    const versions = notified.map((item) => ({ seq: item.seq, outcome: "delivered" }));
    expect((await call("conductor/inbox/ack", { ...reader, receipts: versions })).status).toBe(200);
    await monitor();
    expect(
      (await receive()).filter((item) => item.message || item.notice?.action === "finished"),
    ).toEqual([]);
    expect(await env.DB.prepare("SELECT COUNT(*) FROM conductor_state").first("COUNT(*)")).toBe(0);
  });
}, 30000);

it("Conductor 終了中の Console 操作を監視から Runner に渡し、停止結果と会話を保持する", async () => {
  await withRunner(input, async ({ home, monitor, poll, conductor, faults }) => {
    await writeFile(join(home, ".local/bin/qt-muse"), fakeMuse, { mode: 0o700 });
    faults.muse = true;
    const start = await conductor("start", {
      project_id: "quartetto",
      agent_id: "muse",
      goal: "調査",
      acceptance: ["確認"],
    });
    await poll();
    const post = messageActions(env.DB).postMessage;
    const check = await post({ action: "check", ref: start.lease.task_id });
    const stop = await post({ action: "stop", ref: start.lease.task_id });
    const key = `starts/${start.request_id}`;
    const initial = (await call(key)).body;
    const owner = { owner: "old-monitor" };
    const request = {
      ...owner,
      note: "一時停止",
      reply: "依頼しました",
      interrupt: {
        request_id: start.request_id,
        lease_id: start.lease.id,
        version: initial.version,
      },
    };
    await call("monitor/claim", owner);
    expect((await call(`monitor/messages/${check.id}`, request)).status).toBe(400);
    expect(
      (
        await call(`monitor/messages/${stop.id}`, {
          ...request,
          interrupt: { ...request.interrupt, version: initial.version + 1 },
        })
      ).body.accepted,
    ).toBe(false);
    expect((await getConsoleMessage(env.DB, stop.id))?.picked_at).toBeNull();
    expect((await call(key)).body.control).toBeNull();
    await call("monitor/release", owner);
    await monitor();
    const reply = (id: string) =>
      env.DB.prepare("SELECT text FROM console_replies WHERE in_reply_to=?").bind(id).first("text");
    expect(await reply(check.id)).toContain("作業中");
    expect(await reply(stop.id)).toContain("一時停止を依頼");
    expect((await call(key)).body).toMatchObject({
      control: "interrupt",
      version: initial.version + 1,
    });
    await poll();
    await writeFile(join(home, "stopped"), "");
    await poll();
    await monitor();
    const stopped = (await call(key)).body;
    expect(stopped.result.interrupted).toBe(true);
    await call("monitor/claim", owner);
    expect(
      (
        await call(`monitor/messages/${stop.id}`, {
          ...request,
          interrupt: { ...request.interrupt, version: stopped.version },
        })
      ).body.accepted,
    ).toBe(false);
    await call("monitor/release", owner);
    expect((await call(key)).body.version).toBe(stopped.version);
    expect((await getConsoleMessage(env.DB, stop.id))?.delivered_at).toBeNull();
    expect((await receive()).filter((row) => row.message?.id === stop.id)).toHaveLength(1);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM console_replies WHERE in_reply_to=?")
        .bind(stop.id)
        .first("n"),
    ).toBe(1);
    expect((await call(`leases/${start.lease.id}`)).body.status).toBe("active");
    await conductor("cancel", { lease_id: start.lease.id });
    await poll();
  });
}, 30000);

it("会話を閉じた後も受領確認だけを再送し、本文は同じツールに重ねない", async () => {
  await withRunner(input, async ({ monitor, bridge }) => {
    const message = await messageActions(env.DB).postMessage({
      action: "note",
      text: "続きを確認してください",
    });
    await monitor();
    const setup = `
      import {connect} from "./mods/conductor/runner/connection.ts";
      import {localCaps} from "./mods/conductor/runner/runtime.ts";
      import {state} from "./mods/conductor/src/state.ts";
      import {receiveInbox} from "./mods/conductor/src/session-inbox.ts";
      import {deliverPendingConsoleMessages} from "./mods/conductor/src/console-deliver.ts";
      import {confirmReplies,shownMessages} from "./mods/conductor/src/session-reply.ts";
      import {restoreWakeQueue} from "./mods/conductor/src/wake-storage.ts";
      const {url,request}=connect("hub");
      const caps={
        ...localCaps(request,"mac-a"),
        runtime:"session",
        processRun:async()=>({exitCode:0,stdout:process.env.HOME,stderr:""}),
        modelComplete:async()=>{throw new Error("分類は不要")},
      };
      state.sessionId="conversation";
      state.conductorWorking=true;
    `;
    const first = JSON.parse(
      await bridge(
        `${setup}
      caps.fetch=async(target,options)=>{
        if(target.endsWith("/ack"))throw new Error("切断");
        return request(target,options);
      };
      const result=await deliverPendingConsoleMessages(caps,url);
      await confirmReplies(caps,url,shownMessages());
      console.log(JSON.stringify({result,pending:state.wakeQueue.pendingReceipts}));
    `,
      ),
    );
    expect(first.result.appended.join("")).toContain(message.text);
    expect(first.pending.some((r: { outcome: string }) => r.outcome === "delivered")).toBe(true);
    expect((await getConsoleMessage(env.DB, message.id))?.delivered_at).toBeNull();
    const second = JSON.parse(
      await bridge(
        `${setup}
      await restoreWakeQueue(caps);
      const result=await deliverPendingConsoleMessages(caps,url);
      console.log(JSON.stringify({result,pending:state.wakeQueue.pendingReceipts}));
    `,
      ),
    );
    expect(second.result.appended).toEqual([]);
    expect(second.pending).toEqual([]);
    expect((await getConsoleMessage(env.DB, message.id))?.delivered_at).toBeTruthy();
  });
}, 30000);
