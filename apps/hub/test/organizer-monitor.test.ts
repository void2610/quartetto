import { expect, it } from "vitest";
import { call, env, input, withRunner } from "./runner-fixture.js";

it("監視を別の作業環境で再起動しても、整理役の起動依頼を引き継ぐ", async () => {
  const agent = { agent_id: "codex", provider_id: null, host_id: "mac-a" };
  expect((await call("organizer/settings", agent, "hub", "PUT")).status).toBe(200);
  const snapshot = async () =>
    JSON.parse(
      String(await env.DB.prepare("SELECT snapshot FROM conductor_monitor").first("snapshot")),
    );
  // 日次の整理が始まる前の時刻でも、会話が途切れた後の整理を起動できる。
  await env.DB.prepare("UPDATE conductor_monitor SET snapshot=?")
    .bind(JSON.stringify({ organizer: { lastRuleAt: 1, lastHumanAt: 1 } }))
    .run();
  const starts = async () =>
    (
      await env.DB.prepare(
        "SELECT request_id, lease_id, task_id, status FROM worker_starts WHERE json_extract(input,'$.organizer_delivery') IS NOT NULL",
      ).all()
    ).results;
  await withRunner(input, async ({ monitor }) => {
    await monitor();
  });
  const initial = await snapshot();
  const issued = await starts();
  expect(issued, JSON.stringify(initial.organizer)).toHaveLength(1);
  const work = issued[0];
  expect(work?.status).toBe("queued");
  const task = (await call(`tasks/${work?.task_id}`)).body;
  expect(task.data).toMatchObject({
    organizer: true,
    agent,
    goal: expect.stringContaining("QT_ORGANIZER_TOKEN"),
  });
  expect((await call(`starts/${work?.request_id}`)).body.input).not.toHaveProperty("monitor_owner");
  expect(initial.organizer.running).toMatchObject({
    agent,
    leaseId: work?.lease_id,
    taskId: work?.task_id,
  });
  await withRunner(input, async ({ monitor }) => {
    await monitor();
  });
  expect(await starts()).toEqual(issued);
  expect((await snapshot()).organizer.running).toEqual(initial.organizer.running);
  expect(
    (
      await call(`starts/${work?.request_id}/control`, {
        lease_id: work?.lease_id,
        action: "cancel",
      })
    ).status,
  ).toBe(200);
}, 30000);

it("端末鍵での整理は監視の担当と設定が両方一致する間だけ開始できる", async () => {
  const invite = await call("connections/invite", { role: "hub", device: "mac-a" });
  const key = (await call("connections/redeem", {}, invite.body.invitation)).body.token;
  const project_id = "quartetto";
  const agent = { agent_id: "codex", provider_id: null, host_id: "mac-a" };
  expect((await call("organizer/settings", agent, "hub", "PUT")).status).toBe(200);
  const owner = "organizer-monitor";
  expect((await call("monitor/claim", { owner }, key)).status).toBe(200);
  const task = async () =>
    (await call("tasks", { project_id, title: "整理役", data: { organizer: true } }, key)).body.id;
  const task_id = await task();
  const body = {
    project_id,
    task_id,
    agent_id: agent.agent_id,
    start: { goal: "整理", acceptance: ["確認"] },
  };
  const dispatch = (args: Record<string, unknown>) =>
    call("starts/dispatch", { ...body, ...args }, key);
  expect((await dispatch({})).status).toBe(403);
  expect((await dispatch({ monitor_owner: "old" })).status).toBe(409);
  expect((await dispatch({ monitor_owner: owner, agent_id: "muse" })).status).toBe(409);
  const started = await dispatch({ monitor_owner: owner });
  expect(started.status).toBe(201);
  expect(started.body.external_ref.organizer).toBe(true);
  expect(
    (await dispatch({ task_id: await task(), monitor_owner: owner })).status,
  ).toBeGreaterThanOrEqual(400);
  const cancel = await call(
    `starts/${started.body.external_ref.runner_request_id}/control`,
    {
      lease_id: started.body.id,
      action: "cancel",
    },
    key,
  );
  expect(cancel.status).toBe(200);
  await call("monitor/release", { owner }, key);
  expect((await dispatch({ task_id: await task(), monitor_owner: owner })).status).toBe(409);
});
