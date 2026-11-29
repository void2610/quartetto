import { describe, expect, it } from "vitest";
import {
  type GuardContext,
  applyG01,
  checkG06,
  checkG08,
  checkG09,
  checkG10,
  checkG11,
  checkG12,
  checkG14,
  checkToolCallSync,
  pushDeployDirs,
} from "../src/guards.js";

function ctx(overrides: Partial<GuardContext> = {}): GuardContext {
  return { ...overrides };
}

function bash(command: string) {
  return { tool: "Bash", input: { command } };
}

describe("G-01 / G-13", () => {
  it("request_computer_folder と subscribe_pr_activity を一覧から取り除く", () => {
    expect(
      applyG01([
        "Bash",
        "mcp__claude-code-remote__request_computer_folder",
        "mcp__claude-code-remote__subscribe_pr_activity",
        "Read",
      ]),
    ).toEqual(["Bash", "Read"]);
  });
});

describe("人間の許可を要らない (R-34)", () => {
  it("リポジトリ内への書き込み、書き込み系の Bash、gh、ssh は止めない", () => {
    for (const call of [
      { tool: "Write", input: { file_path: "/repo/src/a.ts" } },
      { tool: "Edit", input: { file_path: "/repo/src/a.ts" } },
      bash("rm -rf dist"),
      bash("gh pr list"),
      bash("ssh mac02 qt-muse submit --goal-file x"),
      bash('grep -e "a|b" src/a.ts > out.txt'),
      { tool: "mcp__claude-code-remote__send_message", input: {} },
      { tool: "mcp__quartetto-conductor__qt_exec_start", input: {} },
    ]) {
      expect(checkToolCallSync(call, ctx()).action, JSON.stringify(call)).toBe("allow");
    }
  });
});

describe("G-06 (FIX-26)", () => {
  const pr = (repo: string) => ({
    tool: "mcp__github__create_pull_request",
    input: { owner: "sample-team", repo },
  });
  it("direct のプロジェクトへの PR 作成は拒否 (branch_policy で決める)", () => {
    expect(
      checkG06(pr("quartetto"), ctx({ projectPolicies: { "sample-team/quartetto": "direct" } }))
        ?.action,
    ).toBe("deny");
    expect(
      checkG06(
        pr("particle-lab"),
        ctx({ projectPolicies: { "sample-team/particle-lab": "direct" } }),
      )?.action,
    ).toBe("deny");
  });
  it("pr のプロジェクトと、方針が分からないプロジェクトは対象外", () => {
    expect(
      checkG06(
        pr("color-journal"),
        ctx({ projectPolicies: { "sample-team/color-journal": "pr" } }),
      ),
    ).toBeNull();
    expect(checkG06(pr("quartetto"), ctx())).toBeNull();
  });
});

describe("G-08", () => {
  it("マージ系は常に拒否", () => {
    expect(checkG08({ tool: "mcp__github__merge_pull_request", input: {} })?.action).toBe("deny");
    expect(checkG08(bash("gh pr merge 1"))?.action).toBe("deny");
  });
  it("連結したコマンドの途中の gh pr merge も拒否", () => {
    expect(checkG08(bash("cd ../demo && gh pr merge 7 --squash"))?.action).toBe("deny");
    expect(checkG08(bash("gh pr view 7; GH_TOKEN=x gh pr merge 7"))?.action).toBe("deny");
    expect(checkG08(bash("true || gh pr merge 7"))?.action).toBe("deny");
  });
  it("gh api の merge (REST の PUT と GraphQL の mutation) も拒否", () => {
    expect(checkG08(bash("gh api -X PUT repos/sample-team/demo/pulls/7/merge"))?.action).toBe("deny");
    expect(
      checkG08(bash("gh api --method=PUT repos/sample-team/demo/pulls/7/merge -f merge_method=squash"))
        ?.action,
    ).toBe("deny");
    expect(
      checkG08(
        bash(
          "gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'",
        ),
      )?.action,
    ).toBe("deny");
    expect(
      checkG08(
        bash(
          "gh api graphql -f query='mutation { enablePullRequestAutoMerge(input: {}) { clientMutationId } }'",
        ),
      )?.action,
    ).toBe("deny");
  });
  it("マージでない gh は G-08 の対象外", () => {
    expect(checkG08(bash("gh pr view 7 --comments"))).toBeNull();
    expect(checkG08(bash("gh api repos/sample-team/demo/pulls/7/merge"))).toBeNull();
    expect(checkG08(bash("gh pr list --search merged"))).toBeNull();
  });
});

describe("G-09 / G-11", () => {
  it("main 以外への push は拒否", () => {
    expect(checkG09(bash("git push origin feature"))?.action).toBe("deny");
  });
  it("強制 push は拒否", () => {
    expect(checkG09(bash("git push --force origin main"))?.action).toBe("deny");
  });
  it("main への push は G-09 では止めない", () => {
    expect(checkG09(bash("git push origin main"))).toBeNull();
    expect(checkG09(bash("git push origin"))).toBeNull();
  });
  it("リダイレクトとパイプの後ろを push 先と読まない", () => {
    expect(checkG09(bash("CLAUDE_GIT_SKILL=push git push 2>&1 | tail -3"))).toBeNull();
    expect(checkG09(bash("git push origin main > /tmp/push.log 2>&1"))).toBeNull();
  });
  it("前に別の節があっても push を見る", () => {
    expect(checkG09(bash("cd /repo && git push origin feature"))?.action).toBe("deny");
    expect(checkG09(bash("true; git push --force origin main"))?.action).toBe("deny");
    expect(checkG09(bash("cd /repo\ngit push -f"))?.action).toBe("deny");
  });
  it("git -C <dir> push と +<refspec> も見る", () => {
    expect(checkG09(bash("git -C /repo push origin feature"))?.action).toBe("deny");
    expect(checkG09(bash("git push origin +main"))?.action).toBe("deny");
    expect(checkG09(bash("git push origin HEAD:refs/heads/main"))).toBeNull();
  });
  it("verify を実行できなければデプロイを拒否", async () => {
    expect((await checkG11(bash("wrangler deploy"), ctx()))?.action).toBe("deny");
  });
  it("verify が通れば許可を求めずに通す", async () => {
    const runVerify = async () => ({ ok: true, stage: "", tail: "" });
    expect((await checkG11(bash("wrangler deploy"), ctx({ runVerify })))?.action).toBe("allow");
    expect((await checkG11(bash("git push origin main"), ctx({ runVerify })))?.action).toBe(
      "allow",
    );
  });
  it("verify が落ちたら段階つきで拒否", async () => {
    const runVerify = async () => ({ ok: false, stage: "test", tail: "1 failed" });
    const decision = await checkG11(bash("git push origin main"), ctx({ runVerify }));
    expect(decision?.action).toBe("deny");
    if (decision?.action === "deny") expect(decision.reason).toContain("test");
  });
  it("前に別の節がある push とデプロイも verify を通す", async () => {
    expect((await checkG11(bash("cd /repo && git push"), ctx()))?.action).toBe("deny");
    expect((await checkG11(bash("cd apps/hub && wrangler deploy"), ctx()))?.action).toBe("deny");
    const runVerify = async () => ({ ok: true, stage: "", tail: "" });
    expect((await checkG11(bash("git push 2>&1 | tail -3"), ctx({ runVerify })))?.action).toBe(
      "allow",
    );
    expect(await checkG11(bash("git status && git log -1"), ctx())).toBeNull();
  });
  it("remote が quartetto でないフォルダへの push・デプロイは G-09 と G-11 を効かせない", async () => {
    const failing = async () => ({ ok: false, stage: "verify", tail: "NG" });
    const c = ctx({ nonQuartettoDirs: new Set(["~/nix-config"]), runVerify: failing });
    const cmd =
      "cd ~/nix-config && git add a && git commit -m x && git fetch -q origin && CLAUDE_GIT_SKILL=push git push";
    expect(await checkG11(bash(cmd), c)).toBeNull();
    expect(await checkG11(bash("git -C ~/nix-config push"), c)).toBeNull();
    expect(checkG09(bash("cd ~/nix-config && git push -f origin feature"), c)).toBeNull();
  });
  it("quartetto への push と、フォルダを決められない push は今までどおり verify する", async () => {
    const failing = async () => ({ ok: false, stage: "verify", tail: "NG" });
    const c = ctx({ nonQuartettoDirs: new Set(["~/nix-config"]), runVerify: failing });
    expect((await checkG11(bash("git push"), c))?.action).toBe("deny");
    expect((await checkG11(bash("cd ~/quartetto && git push"), c))?.action).toBe("deny");
    expect((await checkG11(bash("git -C ~/quartetto push"), c))?.action).toBe("deny");
    expect((await checkG11(bash("cd $DIR && git push"), c))?.action).toBe("deny");
    expect((await checkG11(bash("cd ~/nix-config; cd - && git push"), c))?.action).toBe("deny");
    const mixed = "cd ~/nix-config && git push && cd ~/quartetto && git push";
    expect((await checkG11(bash(mixed), c))?.action).toBe("deny");
  });
  it("pushDeployDirs は cd と git -C の対象を返す", () => {
    expect(pushDeployDirs("cd ~/a && git push")).toEqual(["~/a"]);
    expect(pushDeployDirs("cd /r && git -C sub push")).toEqual(["/r/sub"]);
    expect(pushDeployDirs("git push")).toEqual([]);
  });
  it("DP-02 の rollback は verify なしで許可", async () => {
    expect((await checkG11(bash("wrangler rollback"), ctx({ dp02: true })))?.action).toBe("allow");
  });
});

describe("G-10 / G-12", () => {
  it("生成物の直接編集は拒否", () => {
    const call = {
      tool: "Write",
      input: { file_path: "/repo/plugins/quartetto-conductor/hooks/register.ts" },
    };
    expect(checkG10(call)?.action).toBe("deny");
  });
  it("wrangler secret put / delete / bulk は常に拒否", () => {
    expect(checkG12(bash("wrangler secret put X"))?.action).toBe("deny");
    expect(checkG12(bash("wrangler secret delete X"))?.action).toBe("deny");
    expect(checkG12(bash("wrangler secret bulk"))?.action).toBe("deny");
    expect(checkToolCallSync(bash("wrangler secret put X"), ctx()).action).toBe("deny");
  });
  it("wrangler secret list は G-12 の対象外", () => {
    expect(checkG12(bash("wrangler secret list"))).toBeNull();
  });
});

describe("tool.call の入口", () => {
  it("通常の読み取りは許可", () => {
    expect(checkToolCallSync({ tool: "Read", input: {} }, ctx()).action).toBe("allow");
  });
});

describe("G-14 (Worker の作業中は Conductor を起動し直さない)", () => {
  const lease = {
    id: "lse_0123456789abcdef",
    executor_id: "muse",
    task_id: "tsk_0123456789abcdef",
  };
  const busy = ctx({ listActiveLeases: async () => [lease] });
  const idle = ctx({ listActiveLeases: async () => [] });
  const restarts = [
    "launchctl kickstart -k gui/501/org.nixos.quartetto-conductor",
    "/bin/launchctl bootout gui/501/org.nixos.quartetto-conductor",
    "claude plugin install quartetto-conductor@quartetto --scope user",
    "/opt/homebrew/bin/claude plugin uninstall quartetto-conductor@quartetto --scope user",
    "echo 起動し直します && launchctl kickstart -k gui/501/org.nixos.quartetto-conductor",
  ];

  it("active な lease があれば拒否し、lease を理由に出す", async () => {
    for (const command of restarts) {
      const decision = await checkG14(bash(command), busy);
      expect(decision?.action, command).toBe("deny");
      if (decision?.action === "deny") expect(decision.reason).toContain(lease.id);
    }
  });

  it("lease が無ければ通す", async () => {
    for (const command of restarts) {
      expect((await checkG14(bash(command), idle))?.action, command).toBe("allow");
    }
  });

  it("別のラベルの launchctl と別の plugin の操作は対象にしない", async () => {
    for (const command of [
      "launchctl kickstart -k gui/501/io.quartetto.qt-host-lse_1",
      "launchctl list org.nixos.quartetto-conductor",
      "claude plugin install quartetto-worker@quartetto --scope user",
      "claude plugin marketplace update quartetto",
      "claude plugin list --json",
    ]) {
      expect(await checkG14(bash(command), busy), command).toBeNull();
    }
  });

  it("Hub に届かなければ拒否する", async () => {
    const unreachable = ctx({
      listActiveLeases: async () => {
        throw new Error("curl: (28) timeout");
      },
    });
    const decision = await checkG14(bash(restarts[0] as string), unreachable);
    expect(decision?.action).toBe("deny");
    expect((await checkG14(bash(restarts[0] as string), ctx()))?.action).toBe("deny");
  });
});
