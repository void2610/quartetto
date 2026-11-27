import type { LeaseWithContext } from "@quartetto/core/pure/executor";
import type { Dollar } from "claude-code";
import { describe, expect, it } from "vitest";
import { createMuseAdapter } from "../src/executors/muse.js";

const ctx: LeaseWithContext = {
  lease: {
    id: "lse_0123456789abcdef",
    executor_id: "muse-mac02",
    task_id: "tsk_0123456789abcdef",
    external_ref: { task_url: "https://muse.ai/task/9" },
  },
  executor: {
    id: "muse-mac02",
    kind: "muse",
    capabilities: ["agent:muse"],
    config: { ssh_host: "workhost" },
  },
  project: { id: "demo", repo: null, config: {} },
  task: { id: "tsk_0123456789abcdef", title: "タスク" },
};

function fakeDollar(stdout: string, seen?: string[][]): Dollar {
  return {
    state: {},
    process: {
      run: async (_cmd: string, args: string[]) => {
        seen?.push(args);
        return { code: 0, stdout, stderr: "" };
      },
    },
    tool: {
      call: async () => ({ head: { ref: "qt/tsk_0123456789abcdef-work" } }),
      register: () => undefined,
    },
  } as unknown as Dollar;
}

describe("muse アダプター (9.4, MU-04)", () => {
  it("start は ssh で qt-muse submit を呼び task_url を返す", async () => {
    const seen: string[][] = [];
    const $ = fakeDollar(
      JSON.stringify({ task_url: "https://muse.ai/task/9", state: "running" }),
      seen,
    );
    const out = await createMuseAdapter($).start(ctx, "QT-LEASE: lse_0123456789abcdef\n指示書");
    expect(out.external_ref).toEqual({ task_url: "https://muse.ai/task/9" });
    expect(seen[0]?.[0]).toBe("workhost");
    expect(seen[0]?.[1]).toBe("qt-muse");
    expect(seen[0]?.[2]).toBe("submit");
  });

  it("needs_approval は needs_input へ、driver_error は failed (保存先つき) へ", async () => {
    const approval = fakeDollar(
      JSON.stringify({
        state: "needs_approval",
        approval_request: "実行を許可しますか",
        last_messages: [],
      }),
    );
    expect((await createMuseAdapter(approval).status(ctx)).state).toBe("needs_input");
    const driver = fakeDollar(
      JSON.stringify({
        state: "driver_error",
        error: "要素なし",
        diagnostics: "/Users/user/.local/share/qt-muse/diagnostics/x",
      }),
    );
    const failed = await createMuseAdapter(driver).status(ctx);
    expect(failed.state).toBe("failed");
    if (failed.state === "failed") expect(failed.reason).toContain("diagnostics/x");
  });

  it("done は report を EX-05 で検証して finished", async () => {
    const report = {
      lease_id: "lse_0123456789abcdef",
      task_id: "tsk_0123456789abcdef",
      status: "done",
      summary: "できました",
      pr: "sample-team/demo#7",
      branch: "qt/tsk_0123456789abcdef-work",
      questions: [],
      artifacts: [],
    };
    const $ = fakeDollar(JSON.stringify({ state: "done", report, last_messages: [] }));
    const status = await createMuseAdapter($).status(ctx);
    expect(status.state).toBe("finished");
  });
});
