import { expect, it } from "vitest";
import { createConsoleService } from "../src/console-service.js";
import { startOnMcp } from "./mcp-fixture.js";
import { queryPlan } from "./read-cost.js";
import { call, env, input, runner } from "./runner-fixture.js";

it("Console には読めるタスク名と、最後の起動依頼の状態を渡す", async () => {
  const goal = "https://github.com/example/quartetto\n\n落ちるテストを直す。\n詳細は後述。";
  const { key } = await startOnMcp(env, {
    ...input,
    request_id: "last-start",
    kind: "codex",
    goal,
  });
  const find = async () =>
    (await createConsoleService(env.DB).snapshot()).tasks.find((t) => t.data.goal === goal);
  const row = await env.DB.prepare(
    "SELECT title,task_id FROM worker_starts s JOIN tasks t ON t.id=s.task_id WHERE request_id=?",
  )
    .bind(key)
    .first<{ title: string; task_id: string }>();
  expect(row?.title).toBe("落ちるテストを直す");

  await env.DB.prepare("UPDATE worker_starts SET reason='usage_exhausted' WHERE request_id=?")
    .bind(key)
    .run();
  expect(await find()).toMatchObject({
    title: "落ちるテストを直す",
    last_start: { status: "queued", reason: "usage_exhausted", kind: "codex", report_status: null },
  });

  // 1行目をそのまま名前にしていた頃のタスクも、読める名前で渡す
  await env.DB.batch([
    env.DB.prepare("UPDATE tasks SET title=?,status='interrupted' WHERE id=?").bind(
      "https://github.com/example/quartetto",
      row?.task_id ?? "",
    ),
    env.DB.prepare(
      "UPDATE worker_starts SET status='finished',reason=NULL,result='{\"status\":\"done\"}' WHERE request_id=?",
    ).bind(key),
  ]);
  expect(await find()).toMatchObject({
    title: "落ちるテストを直す",
    last_start: { status: "finished", report_status: "done" },
  });
});

it("最後の起動依頼は、タスクごとに索引で1件だけ引く", async () => {
  const plan = await queryPlan(
    env.DB,
    `SELECT s.task_id FROM tasks t JOIN worker_starts s ON s.request_id = (
         SELECT request_id FROM worker_starts WHERE task_id = t.id ORDER BY created_at DESC LIMIT 1)
       WHERE t.status IN ('open', 'interrupted')`,
    [],
  );
  expect(plan).not.toMatch(/SCAN (?:s|worker_starts)\b/);
  expect(plan).toContain("worker_starts_history");
});

it("返事と承認を待つ担当の問いかけを渡し、人が止めた担当や操作中の担当には付けない", async () => {
  const { key } = await startOnMcp(env, { ...input, request_id: "asking", kind: "codex" });
  const claimed = (await call(`${runner}${key}/claim?kinds=codex`, {}, "relay")).body.start;
  const asking = async (result: object, control: string | null = null) => {
    await env.DB.prepare(
      "UPDATE worker_starts SET status='held',reason='どちらにしますか',result=?,control=? WHERE request_id=?",
    )
      .bind(JSON.stringify(result), control, key)
      .run();
    const { leases } = await createConsoleService(env.DB).snapshot();
    return leases.find((l) => l.id === claimed.lease_id)?.asking;
  };
  const state = "needs_input";
  expect(await asking({ state })).toEqual({ kind: "input", text: "どちらにしますか" });
  expect(await asking({ state, approval_waiting: true })).toMatchObject({ kind: "approval" });
  expect(await asking({ state, interrupted: true })).toBeUndefined();
  expect(await asking({ state: "usage_limited" })).toBeUndefined();
  expect(await asking({ state }, "cancel")).toBeUndefined();
});
