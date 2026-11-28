import { describe, expect, it } from "vitest";
import {
  applyWorkerToolList,
  checkStopReport,
  checkWorkerToolCall,
  pushTargetBranch,
} from "../src/worker.js";

const active = {
  leaseId: "lse_0123456789abcdef",
  taskId: "tsk_0123456789abcdef",
  branch: "work/tsk_0123456789abcdef-work",
};
const inactive = { leaseId: null, taskId: null };

describe("Worker mod (8節)", () => {
  it("W-01 / W-02: 購読とマージ系を一覧から取り除く", () => {
    expect(
      applyWorkerToolList([
        "Bash",
        "mcp__claude-code-remote__subscribe_pr_activity",
        "mcp__github__merge_pull_request",
        "mcp__github__enable_pr_auto_merge",
        "Read",
      ]),
    ).toEqual(["Bash", "Read"]);
  });

  it("W-03: lease の無いセッションではすべて素通し", () => {
    expect(
      checkWorkerToolCall({ tool: "Bash", input: { command: "gh pr merge 1" } }, inactive).action,
    ).toBe("allow");
    expect(checkStopReport("報告なし", inactive).ok).toBe(true);
  });

  it("W-02: gh pr merge を拒否", () => {
    expect(
      checkWorkerToolCall({ tool: "Bash", input: { command: "gh pr merge 12" } }, active).action,
    ).toBe("deny");
  });

  it("W-05 (FIX-22): push できるのは QT-BRANCH だけ", () => {
    const push = (command: string, branch?: string) =>
      checkWorkerToolCall({ tool: "Bash", input: { command } }, active, branch).action;
    expect(push("git push origin work/tsk_0123456789abcdef-work")).toBe("allow");
    expect(push("git push origin main")).toBe("deny");
    expect(push("git push origin feature-x")).toBe("deny");
    expect(push("git push origin qt/tsk_0123456789abcdef-work")).toBe("deny");
    expect(push("git push", "work/tsk_0123456789abcdef-work")).toBe("allow");
    expect(push("git push", "main")).toBe("deny");
    expect(pushTargetBranch("git push origin HEAD:work/tsk_0123456789abcdef-a")).toBe(
      "work/tsk_0123456789abcdef-a",
    );
    expect(pushTargetBranch("git status")).toBeUndefined();
  });

  it("W-04: qt-report が無ければ止め、合えば通す", () => {
    expect(checkStopReport("終わりました", active).ok).toBe(false);
    const good = [
      "作業が終わりました。",
      "```qt-report",
      JSON.stringify({
        lease_id: "lse_0123456789abcdef",
        task_id: "tsk_0123456789abcdef",
        status: "done",
        summary: "実装しました",
        pr: null,
        branch: "qt/tsk_0123456789abcdef-work",
        questions: [],
        artifacts: [],
      }),
      "```",
    ].join("\n");
    expect(checkStopReport(good, active).ok).toBe(true);
    const wrongLease = good.replace("lse_0123456789abcdef", "lse_ffffffffffffffff");
    expect(checkStopReport(wrongLease, active).ok).toBe(false);
  });
});
