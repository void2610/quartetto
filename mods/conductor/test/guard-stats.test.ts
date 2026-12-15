import { checkToolCall } from "@quartetto/core/pure/guards";
import { expect, it } from "vitest";
import type { HubFetch } from "../src/caps.js";
import { GuardStats } from "../src/guard-stats.js";
import { runHubTool } from "../src/tools.js";

it("同じ対象の再拒否と、その後に許可した最後の1回を数える", () => {
  const stats = new GuardStats();
  const call = { tool: "qt_exec_start", input: { task_id: "private-id", goal: "private-goal" } };
  stats.record(call, "G-15", 0);
  stats.record(call, "G-15", 1);
  stats.record({ ...call, input: { task_id: "other" } }, null, 2);
  stats.record(call, null, 3);
  stats.record(call, null, 4);
  expect(stats.snapshot().rules).toEqual([
    { rule: "G-15", denied: 2, repeated: 1, later_allowed: 1, unscoped: 0 },
  ]);
  expect(JSON.stringify(stats.snapshot())).not.toContain("private");
});

it("対象不明と期限切れは再許可に含めず、理由の文面を使わずに集計する", async () => {
  const stats = new GuardStats();
  const call = { tool: "Bash", input: { command: "git push --force origin main" } };
  await checkToolCall(call, {}, (rule) => stats.record(call, rule, 0));
  stats.record(call, null, 1);
  const scoped = { tool: "qt_exec_send", input: { lease_id: "l" } };
  stats.record(scoped, "video", 0);
  stats.record(scoped, null, 601000);
  expect(stats.snapshot().rules).toMatchObject([
    { rule: "G-09", unscoped: 1, later_allowed: 0 },
    { rule: "video", later_allowed: 0 },
  ]);
});
it("通常の要約には集計を加えず、指定したときだけ返す", async () => {
  const fetch = (async () => ({
    ok: true,
    status: 200,
    headers: {},
    text: '{"ok":true}',
  })) as HubFetch;
  expect(await runHubTool(fetch, "https://hub.example", "qt_summary", {})).toEqual({ ok: true });
  expect(
    await runHubTool(fetch, "https://hub.example", "qt_summary", { guard_stats: true }),
  ).toMatchObject({ ok: true, guard_stats: { window_minutes: 10 } });
});
