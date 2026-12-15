import { expect, it, vi } from "vitest";
import type { Caps } from "../src/caps.js";
import { runExecTool } from "../src/exec-tools.js";
import { checkPrimaryWaits } from "../src/primary-wait.js";
import { emptyWakeQueue, state } from "../src/state.js";
import { restoreWakeQueue } from "../src/wake-storage.js";

it("満員なら再起動後も同じタスクを待ち、空いたときに一度だけ再試行を促す", async () => {
  state.wakeQueue = emptyWakeQueue();
  const task_id = "tsk_aaaaaaaaaaaaaaaa";
  let saved = "";
  let ready = false;
  let status = "open";
  const add = vi.fn();
  const fetch = vi.fn(async (url: string) => {
    const busy = url.endsWith("/v1/starts/dispatch");
    const data = busy
      ? { error: { code: "primary_busy", message: "使用中", details: { task_id } } }
      : url.includes("/candidates?")
        ? { recommended_agent_id: ready ? "muse" : null }
        : { status };
    return { ok: !busy, status: busy ? 409 : 200, text: JSON.stringify(data), headers: {} };
  });
  const caps = {
    fetch,
    fsWrite: async (_path: string, text: string) => {
      saved = text;
    },
    fsRead: async () => saved,
    processRun: async () => ({ exitCode: 0, stdout: "/tmp" }),
  } as unknown as Caps;
  const hubUrl = "https://hub.example";
  const start = () =>
    runExecTool(caps, hubUrl, "qt_exec_start", {
      task_id,
      project_id: "quartetto",
      goal: "確認",
      acceptance: ["確認できる"],
      requires: [],
    });
  expect(await start()).toMatchObject({ error: { code: "primary_busy" } });
  state.wakeQueue = emptyWakeQueue();
  await restoreWakeQueue(caps);
  const tick = () => checkPrimaryWaits({ fetch, hubUrl, add });
  await tick();
  expect(add).not.toHaveBeenCalled();
  expect(
    fetch.mock.calls.some(([url]) => url.includes("requires=&exclude_pool_id=claude-subscription")),
  ).toBe(true);
  ready = true;
  await tick();
  await tick();
  expect(add).toHaveBeenCalledTimes(1);
  expect(add).toHaveBeenCalledWith(
    expect.objectContaining({ ref: task_id, action: "primary_ready" }),
  );
  await start();
  status = "cancelled";
  await tick();
  expect(state.wakeQueue.primaryWaits).toEqual({});
  expect(add).toHaveBeenCalledTimes(1);
});
