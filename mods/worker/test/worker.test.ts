import { describe, expect, it } from "vitest";
import {
  MAIN_PUSH_GRANT_MS,
  applyWorkerToolList,
  checkStopReport,
  checkWorkerToolCall,
  isForcePush,
  mainPushGrantedUntil,
  pushTargetBranches,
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
    expect(pushTargetBranches("git push origin HEAD:work/tsk_0123456789abcdef-a")).toEqual([
      "work/tsk_0123456789abcdef-a",
    ]);
    expect(pushTargetBranches("git status")).toBeUndefined();
    expect(pushTargetBranches("git push origin HEAD:main 2>&1")).toEqual(["main"]);
    expect(pushTargetBranches("git push origin main > /tmp/log 2>/dev/null")).toEqual(["main"]);
  });

  it("W-05: refspec の行き先 (src:dst の dst、複数の refspec のそれぞれ) を読む", () => {
    const b = "work/tsk_db54f56de5e9450d";
    const state = { ...active, branch: b };
    const push = (command: string, current?: string) =>
      checkWorkerToolCall({ tool: "Bash", input: { command } }, state, current).action;
    // win01 で通ってしまった2つの形
    expect(pushTargetBranches(`git push -q origin HEAD:${b} HEAD:main`)).toEqual([b, "main"]);
    expect(push(`git push -q origin HEAD:${b} HEAD:main`)).toBe("deny");
    expect(pushTargetBranches(`git push origin ${b}:main`)).toEqual(["main"]);
    expect(push(`git push origin ${b}:main 2>&1 | tail -2`)).toBe("deny");
    // 前置き・オプション・refs/heads
    expect(push("cd sub && git push -q origin HEAD:main")).toBe("deny");
    expect(push("git -C sub push origin HEAD:main")).toBe("deny");
    expect(push("git -c user.name=x push origin a:refs/heads/main")).toBe("deny");
    expect(push("git push -o ci.skip origin HEAD:main")).toBe("deny");
    expect(push(`git push origin HEAD:${b}`)).toBe("allow");
    expect(push("git push -q origin HEAD", b)).toBe("allow");
    expect(push("git push -q origin HEAD", "main")).toBe("deny");
    expect(push("git push --all origin")).toBe("deny");
    // 節のどこかに main への push があれば止める
    expect(push(`git push origin HEAD:${b}; git push origin HEAD:main`)).toBe("deny");
  });

  it("W-05: 人間がじかに main への push を言いつけてから1時間は main への push を通す", () => {
    const t0 = Date.parse("2026-12-04T23:21:54Z");
    const b = "work/tsk_db54f56de5e9450d";
    const said = (text: string) => ({ text, at: t0 });
    expect(
      mainPushGrantedUntil([said("サブモジュールはmainにpushしろって何度言ったらわかる？")]),
    ).toBe(t0 + MAIN_PUSH_GRANT_MS);
    expect(mainPushGrantedUntil([said("色の日記もmainにpushしろ")])).toBe(t0 + MAIN_PUSH_GRANT_MS);
    expect(mainPushGrantedUntil([said("main に push して")])).toBe(t0 + MAIN_PUSH_GRANT_MS);
    expect(mainPushGrantedUntil([said("main にプッシュしといて")])).toBe(t0 + MAIN_PUSH_GRANT_MS);
    expect(mainPushGrantedUntil([said("main に push するな")])).toBeNull();
    expect(mainPushGrantedUntil([said("日本語で報告")])).toBeNull();
    expect(mainPushGrantedUntil([])).toBeNull();
    // いちばん新しい言いつけから数える
    expect(
      mainPushGrantedUntil([said("mainにpushしろ"), { text: "mainにpushして", at: t0 + 1000 }]),
    ).toBe(t0 + 1000 + MAIN_PUSH_GRANT_MS);

    const state = {
      ...active,
      branch: b,
      humanUtterances: [said("色の日記もmainにpushしろ")],
    };
    const push = (command: string, now: number) =>
      checkWorkerToolCall({ tool: "Bash", input: { command } }, state, undefined, now).action;
    expect(push(`git push origin ${b}:main`, t0 + 60_000)).toBe("allow");
    expect(push(`git push -q origin HEAD:${b} HEAD:main`, t0 + 60_000)).toBe("allow");
    // 1時間を過ぎたら止める
    expect(push(`git push origin ${b}:main`, t0 + MAIN_PUSH_GRANT_MS)).toBe("deny");
    // 言いつけは main だけ。ほかの枝は止める
    expect(push("git push origin HEAD:feature-x", t0 + 60_000)).toBe("deny");
    // 言いつけがあっても強制 push は止める
    expect(push("git push -f origin HEAD:main", t0 + 60_000)).toBe("deny");
  });

  it("W-05 (FIX-26): 強制 push は常に拒否", () => {
    const push = (command: string) =>
      checkWorkerToolCall({ tool: "Bash", input: { command } }, active).action;
    expect(push("git push --force origin work/tsk_0123456789abcdef-work")).toBe("deny");
    expect(push("git push origin work/tsk_0123456789abcdef-work --force-with-lease")).toBe("deny");
    expect(push("git push -f origin work/tsk_0123456789abcdef-work")).toBe("deny");
    expect(push("git push origin +work/tsk_0123456789abcdef-work")).toBe("deny");
    expect(isForcePush("git push origin HEAD:main")).toBe(false);
    expect(isForcePush("git pull --rebase")).toBe(false);
  });

  it("W-08 (FIX-26): QT-PR: none では PR 作成を拒否、draft では許可", () => {
    const direct = { ...active, branch: "main", pr: "none" as const };
    const draft = { ...active, pr: "open" as const };
    expect(
      checkWorkerToolCall(
        {
          tool: "mcp__github__create_pull_request",
          input: { owner: "sample-team", repo: "quartetto" },
        },
        direct,
      ).action,
    ).toBe("deny");
    expect(
      checkWorkerToolCall({ tool: "Bash", input: { command: "gh pr create --draft" } }, direct)
        .action,
    ).toBe("deny");
    expect(
      checkWorkerToolCall(
        {
          tool: "mcp__github__create_pull_request",
          input: { owner: "sample-team", repo: "quartetto" },
        },
        draft,
      ).action,
    ).toBe("allow");
  });

  it("W-05 (FIX-26): QT-PR: none では base への push の前に git pull --rebase を求める", () => {
    const direct = {
      leaseId: active.leaseId,
      taskId: active.taskId,
      branch: "main",
      pr: "none" as const,
      pulledRebase: false,
    };
    // rebase なしの push は拒否
    expect(
      checkWorkerToolCall({ tool: "Bash", input: { command: "git push origin HEAD:main" } }, direct)
        .action,
    ).toBe("deny");
    // rebase してから push は許可 (同じコマンド内でもよい)
    expect(
      checkWorkerToolCall(
        { tool: "Bash", input: { command: "git pull --rebase && git push origin HEAD:main" } },
        direct,
      ).action,
    ).toBe("allow");
    // rebase を先に実行すれば、次回の push は通る
    expect(
      checkWorkerToolCall(
        { tool: "Bash", input: { command: "git pull --rebase origin main" } },
        direct,
      ).action,
    ).toBe("allow");
    expect(
      checkWorkerToolCall({ tool: "Bash", input: { command: "git push origin HEAD:main" } }, direct)
        .action,
    ).toBe("allow");
    // 別のブランチへの push は QT-BRANCH の検査で拒否される
    const fresh = { ...direct, pulledRebase: false };
    expect(
      checkWorkerToolCall(
        { tool: "Bash", input: { command: "git pull --rebase && git push origin feature-x" } },
        fresh,
      ).action,
    ).toBe("deny");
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
