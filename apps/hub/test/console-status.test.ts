import type { MachineReport } from "@quartetto/core/pure/machine";
import type { RunnerDevice } from "@quartetto/core/pure/runner-setup";
import { expect, it } from "vitest";
import { createConsoleService } from "../src/console-service.js";
import { startOnMcp } from "./mcp-fixture.js";
import { queryPlan } from "./read-cost.js";
import { call, env, input } from "./runner-fixture.js";

const report: MachineReport = {
  cores: 8,
  load: 2,
  memory: { total_mb: 16384, used_mb: 8192 },
  swap: null,
  disk: null,
  heavy: [],
  unity_room: 5,
};

it("状態の一覧は、マシンの測定・使っている枠・Hub の記録だけを返し、タスクの内容を含めない", async () => {
  const goal = "画面に出してはいけない依頼の本文";
  await startOnMcp(env, { ...input, request_id: "status-1", kind: "codex", goal });
  const hosts = (await createConsoleService(env.DB).hosts()).map((h) => h.id);
  const device = (state: RunnerDevice["state"]): RunnerDevice => ({
    host: hosts[0] as string,
    key_id: "dev_0123456789abcdef",
    enabled: true,
    state,
    checked_at: "2026-01-01T00:00:00Z",
    health: {
      root: "ok",
      muse: false,
      projects: { a: "ok", b: "missing", c: "ok" },
      work: { c: { branch: "feature", changes: 2, unpushed: 1 } },
      machine: report,
    },
  });
  const read = (state: RunnerDevice["state"]) =>
    createConsoleService(env.DB, {
      version: "abc",
      runnerDevices: async () => [device(state)],
    }).status();

  const status = await read("ready");
  expect(status.machines[0]).toMatchObject({
    report,
    runner: { state: "ready", enabled: true },
    missing_projects: ["b"],
    folders: {
      a: { state: "ok", work: null },
      b: { state: "missing", work: null },
      c: { state: "ok", work: { branch: "feature", changes: 2, unpushed: 1 } },
    },
  });
  expect(status.service).toMatchObject({ version: "abc", monitor: false, platform: null });
  expect(status.service.last_request_at).not.toBeNull();
  expect(JSON.stringify(status)).not.toContain(goal);
  // 応答の途絶えた端末の古い測定を、今の値として見せない
  expect((await read("offline")).machines[0]?.report).toBeNull();
});

it("始められなかった依頼を理由ごとに数え、取り消しは数えない", async () => {
  const add = async (request_id: string, reason: string) => {
    const { key } = await startOnMcp(env, {
      ...input,
      request_id,
      kind: "codex",
      goal: request_id,
    });
    await env.DB.prepare("UPDATE worker_starts SET status='failed',reason=? WHERE request_id=?")
      .bind(reason, key)
      .run();
  };
  await add("refused-1", "unity_slots_full: desk で Unity が 2 個動いています");
  await add("refused-2", "unity_slots_full: desk で Unity が 3 個動いています");
  await add("refused-3", "cancelled");
  const { requests, reasons } = await createConsoleService(env.DB).refusals();
  expect(reasons).toEqual([{ reason: "unity_slots_full", count: 2, last_at: expect.any(String) }]);
  expect(requests).toBeGreaterThanOrEqual(3);
});

it("Cloudflare の使用量は1行だけ持ち、形の違うものは断る", async () => {
  const day = { date: "2026-01-01", requests: 1, rows_read: 2, rows_written: 3 };
  const send = (days: unknown[]) => call("monitor/platform", { days });
  expect((await send([day])).status).toBe(200);
  expect((await send([day, { ...day, date: "2026-01-02" }])).status).toBe(200);
  expect((await send([{ ...day, requests: -1 }])).status).toBe(400);
  const { platform } = (await createConsoleService(env.DB).status()).service;
  expect(platform?.days).toHaveLength(2);
});

it("最後の依頼と通知の時刻は、表を読み切らずに1行だけで決める", async () => {
  for (const table of ["worker_starts", "github_deliveries"]) {
    const plan = await queryPlan(
      env.DB,
      `SELECT rowid FROM ${table} ORDER BY rowid DESC LIMIT 1`,
      [],
    );
    expect(plan).not.toContain("TEMP B-TREE");
  }
});
