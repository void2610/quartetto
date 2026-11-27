import { describe, expect, it } from "vitest";
import { type DriverLike, EXIT, UsageError, main, parseArgs, runCommand } from "../src/cli.js";
import { toMuseStatus } from "../src/state.js";

const fakeDriver: DriverLike = {
  submit: async (goal) => ({
    task_url: `https://muse.ai/task/1?goal=${goal.length}`,
    state: "running",
  }),
  status: async () => ({ state: "running", last_messages: [] }),
  history: async (taskUrl) => ({ task_url: taskUrl, messages: ["a", "b", "c", "d"] }),
  reply: async () => ({ ok: true }),
  approve: async () => ({ ok: true }),
  cancel: async () => ({ ok: true }),
};

describe("qt-muse CLI (MU-03, MU-05)", () => {
  it("引数を解釈する。不正なら UsageError (終了コード2)", () => {
    expect(parseArgs(["status", "--task", "https://muse.ai/t"])).toEqual({
      command: "status",
      options: { task: "https://muse.ai/t" },
    });
    expect(() => parseArgs(["bogus"])).toThrow(UsageError);
    expect(() => parseArgs(["status", "--task"])).toThrow(UsageError);
  });

  it("submit は --goal の文面をドライバへ渡す", async () => {
    const out = (await runCommand(fakeDriver, parseArgs(["submit", "--goal", "やって"]))) as {
      task_url: string;
    };
    expect(out.task_url).toContain("goal=3");
  });

  it("history は全件を返し、approve はボタンを押す", async () => {
    expect(await runCommand(fakeDriver, parseArgs(["history", "--task", "u"]))).toEqual({
      task_url: "u",
      messages: ["a", "b", "c", "d"],
    });
    expect(await runCommand(fakeDriver, parseArgs(["approve", "--task", "u"]))).toEqual({
      ok: true,
    });
  });

  it("status / reply / cancel が通る", async () => {
    expect(await runCommand(fakeDriver, parseArgs(["status", "--task", "u"]))).toEqual({
      state: "running",
      last_messages: [],
    });
    expect(
      await runCommand(fakeDriver, parseArgs(["reply", "--task", "u", "--text", "はい"])),
    ).toEqual({ ok: true });
    expect(await runCommand(fakeDriver, parseArgs(["cancel", "--task", "u"]))).toEqual({
      ok: true,
    });
  });

  it("main の終了コード: 成功 0、引数誤り 2", async () => {
    expect(await main(["status", "--task", "u"], fakeDriver)).toBe(EXIT.ok);
    expect(await main(["nope"], fakeDriver)).toBe(EXIT.usage);
  });
});

describe("状態の整形 (MU-04)", () => {
  it("承認があれば needs_approval、停止ボタンがあれば running", () => {
    expect(
      toMuseStatus({
        stopVisible: false,
        approvalText: "許可しますか",
        messages: ["a"],
        errorText: null,
      }).state,
    ).toBe("needs_approval");
    expect(
      toMuseStatus({ stopVisible: true, approvalText: null, messages: [], errorText: null }).state,
    ).toBe("running");
  });

  it("done では最後の応答から qt-report を取り出す", () => {
    const last = [
      "```qt-report",
      JSON.stringify({
        lease_id: "lse_0123456789abcdef",
        task_id: "tsk_0123456789abcdef",
        status: "done",
        summary: "できました",
        pr: null,
        branch: null,
        questions: [],
        artifacts: [],
      }),
      "```",
    ].join("\n");
    const status = toMuseStatus({
      stopVisible: false,
      approvalText: null,
      messages: ["途中", last],
      errorText: null,
    });
    expect(status.state).toBe("done");
    expect(status.report?.status).toBe("done");
  });
});
