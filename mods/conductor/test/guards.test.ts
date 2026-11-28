import { describe, expect, it } from "vitest";
import { createAuthorization } from "../src/authorizations.js";
import {
  type GuardContext,
  applyG01,
  checkG02,
  checkG03,
  checkG04,
  checkG05,
  checkG06,
  checkG08,
  checkG09,
  checkG10,
  checkG11,
  checkG12,
  checkToolCallSync,
  isReadOnlyCommand,
} from "../src/guards.js";

const now = new Date("2026-11-28T03:00:00.000Z");

function ctx(overrides: Partial<GuardContext> = {}): GuardContext {
  return { authorizations: [], now, ...overrides };
}

function auth(scope: "write" | "push_deploy" | "external", at: Date = now) {
  return createAuthorization(scope, "人間の指示の原文の一部です", "utt_1", at);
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

describe("G-02 (FIX-23)", () => {
  it("許可のない qt_exec_start は拒否し、理由に qt_authorize の案内が入る", () => {
    const decision = checkG02({ tool: "qt_exec_start", input: {} }, ctx());
    expect(decision?.action).toBe("deny");
    if (decision?.action === "deny") expect(decision.reason).toContain("qt_authorize");
  });
  it("scope: external の許可があれば許可", () => {
    expect(
      checkG02({ tool: "qt_exec_start", input: {} }, ctx({ authorizations: [auth("external")] }))
        ?.action,
    ).toBe("allow");
  });
  it("scope が違う許可では通らない", () => {
    expect(
      checkG02({ tool: "qt_exec_start", input: {} }, ctx({ authorizations: [auth("write")] }))
        ?.action,
    ).toBe("deny");
  });
  it("期限切れの許可は使えない", () => {
    const expired = auth("external", new Date(now.getTime() - 31 * 60_000));
    expect(
      checkG02({ tool: "qt_exec_start", input: {} }, ctx({ authorizations: [expired] }))?.action,
    ).toBe("deny");
  });
  it("Gmail の読み取り (list) は対象外、get_message と send_message は対象", () => {
    expect(checkG02({ tool: "mcp__gmail__list_messages", input: {} }, ctx())).toBeNull();
    expect(checkG02({ tool: "mcp__gmail__get_message", input: {} }, ctx())?.action).toBe("deny");
    expect(checkG02({ tool: "mcp__gmail__send_message", input: {} }, ctx())?.action).toBe("deny");
  });
});

describe("G-03 / G-07 (FIX-23)", () => {
  it("gh は許可がなければ拒否", () => {
    expect(checkG03(bash("gh pr list"), ctx())?.action).toBe("deny");
  });
  it("gh は scope: external の許可で通る", () => {
    expect(checkG03(bash("gh pr list"), ctx({ authorizations: [auth("external")] }))?.action).toBe(
      "allow",
    );
  });
  it("ssh の qt-muse status は読み取りとして許可 (G-07)", () => {
    expect(checkG03(bash("ssh mac02 qt-muse status abc"), ctx())?.action).toBe("allow");
  });
  it("ssh の qt-muse submit は拒否", () => {
    expect(checkG03(bash("ssh mac02 qt-muse submit abc"), ctx())?.action).toBe("deny");
  });
});

describe("G-04 (FIX-23)", () => {
  it("許可がなければリポジトリ内への書き込みを拒否", () => {
    const call = { tool: "Write", input: { file_path: "/repo/src/a.ts" } };
    expect(checkG04(call, ctx(), true)?.action).toBe("deny");
  });
  it("スクラッチパッドは許可", () => {
    const call = { tool: "Write", input: { file_path: "/tmp/scratchpad/a.txt" } };
    expect(checkG04(call, ctx(), false)?.action).toBe("allow");
  });
  it("scope: write の許可があれば止めない", () => {
    const call = { tool: "Write", input: { file_path: "/repo/src/a.ts" } };
    expect(checkG04(call, ctx({ authorizations: [auth("write")] }), true)).toBeNull();
  });
  it("リポジトリ外は許可がなくても通す", () => {
    const call = { tool: "Write", input: { file_path: "/tmp/other/a.txt" } };
    expect(checkG04(call, ctx(), false)?.action).toBe("allow");
  });
});

describe("G-05 (FIX-23)", () => {
  it("読み取り専用は許可なしで通る", () => {
    expect(checkG05(bash("git status"), ctx())?.action).toBe("allow");
    expect(checkG05(bash("git fetch origin"), ctx())?.action).toBe("allow");
    expect(checkG05(bash("wrangler secret list"), ctx())?.action).toBe("allow");
    expect(checkG05(bash("wrangler whoami"), ctx())?.action).toBe("allow");
    expect(checkG05(bash("curl -sS https://example.com"), ctx())?.action).toBe("allow");
  });
  it("読み取り専用だけをパイプでつないだものも通る", () => {
    expect(isReadOnlyCommand("git status | head -5")).toBe(true);
    expect(isReadOnlyCommand("git log --oneline | wc -l && ls")).toBe(true);
    expect(isReadOnlyCommand("npx rg pattern")).toBe(true);
    expect(checkG05(bash("git status | head -5"), ctx())?.action).toBe("allow");
  });
  it("書き込みを含む連結は拒否", () => {
    expect(isReadOnlyCommand("git status && rm x")).toBe(false);
    expect(isReadOnlyCommand("cat a.txt > b.txt")).toBe(false);
    expect(checkG05(bash("find . -delete"), ctx())?.action).toBe("deny");
    expect(checkG05(bash("rm -rf x"), ctx())?.action).toBe("deny");
    expect(checkG05(bash("curl -d x https://example.com"), ctx())?.action).toBe("deny");
  });
  it("scope: write の許可があれば書き込み系も通る", () => {
    expect(checkG05(bash("rm -rf x"), ctx({ authorizations: [auth("write")] }))?.action).toBe(
      "allow",
    );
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
  it("マージでない gh は G-08 の対象外 (G-03 が別に判定する)", () => {
    expect(checkG08(bash("gh pr view 7 --comments"))).toBeNull();
    expect(checkG08(bash("gh api repos/sample-team/demo/pulls/7/merge"))).toBeNull();
    expect(checkG08(bash("gh pr list --search merged"))).toBeNull();
  });
});

describe("G-09 / G-11 (FIX-23)", () => {
  it("main 以外への push は拒否", () => {
    expect(checkG09(bash("git push origin feature"))?.action).toBe("deny");
  });
  it("強制 push は拒否", () => {
    expect(checkG09(bash("git push --force origin main"))?.action).toBe("deny");
  });
  it("main への push は G-09 では止めない", () => {
    expect(checkG09(bash("git push origin main"))).toBeNull();
  });
  it("scope: push_deploy がなければデプロイを拒否", async () => {
    expect((await checkG11(bash("wrangler deploy"), ctx()))?.action).toBe("deny");
    expect(
      (await checkG11(bash("wrangler deploy"), ctx({ authorizations: [auth("write")] })))?.action,
    ).toBe("deny");
  });
  it("push_deploy の許可があり verify が通れば許可", async () => {
    const runVerify = async () => ({ ok: true, stage: "", tail: "" });
    expect(
      (
        await checkG11(
          bash("wrangler deploy"),
          ctx({ authorizations: [auth("push_deploy")], runVerify }),
        )
      )?.action,
    ).toBe("allow");
  });
  it("verify が落ちたら段階つきで拒否", async () => {
    const runVerify = async () => ({ ok: false, stage: "test", tail: "1 failed" });
    const decision = await checkG11(
      bash("git push origin main"),
      ctx({ authorizations: [auth("push_deploy")], runVerify }),
    );
    expect(decision?.action).toBe("deny");
    if (decision?.action === "deny") expect(decision.reason).toContain("test");
  });
  it("DP-02 の rollback は許可があれば verify なしで許可", async () => {
    expect(
      (
        await checkG11(
          bash("wrangler rollback"),
          ctx({ authorizations: [auth("push_deploy")], dp02: true }),
        )
      )?.action,
    ).toBe("allow");
  });
});

describe("G-10 / G-12 (FIX-23)", () => {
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
    expect(
      checkToolCallSync(
        bash("wrangler secret put X"),
        ctx({ authorizations: [auth("write")] }),
        null,
      ).action,
    ).toBe("deny");
  });
  it("wrangler secret list は G-12 の対象外", () => {
    expect(checkG12(bash("wrangler secret list"))).toBeNull();
  });
});

describe("tool.call の入口", () => {
  it("通常の読み取りは許可", () => {
    expect(checkToolCallSync({ tool: "Read", input: {} }, ctx(), null).action).toBe("allow");
  });
});
