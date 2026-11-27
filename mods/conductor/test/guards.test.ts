import { describe, expect, it } from "vitest";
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
} from "../src/guards.js";
import {
  canHumanOnlyChange,
  consumeGrant,
  createGrant,
  findGrant,
  revokeGrants,
} from "../src/modes.js";

const now = new Date("2026-11-27T00:00:00.000Z");

function ctx(overrides: Partial<GuardContext> = {}): GuardContext {
  return { mode: "think", grants: [], now, ...overrides };
}

function bash(command: string) {
  return { tool: "Bash", input: { command } };
}

describe("G-01", () => {
  it("request_computer_folder を一覧から取り除く", () => {
    expect(applyG01(["Bash", "mcp__claude-code-remote__request_computer_folder", "Read"])).toEqual([
      "Bash",
      "Read",
    ]);
  });
});

describe("G-02", () => {
  it("許可のない qt_exec_start は確認", () => {
    expect(checkG02({ tool: "qt_exec_start", input: {} }, ctx())?.action).toBe("confirm");
  });
  it("許可があれば許可", () => {
    const grant = createGrant("qt_exec_start", now);
    expect(checkG02({ tool: "qt_exec_start", input: {} }, ctx({ grants: [grant] }))?.action).toBe(
      "allow",
    );
  });
  it("期限切れの許可は使えない", () => {
    const grant = createGrant("qt_exec_start", new Date(now.getTime() - 60 * 60_000));
    expect(checkG02({ tool: "qt_exec_start", input: {} }, ctx({ grants: [grant] }))?.action).toBe(
      "confirm",
    );
  });
  it("Gmail の読み取りは対象外", () => {
    expect(checkG02({ tool: "mcp__gmail__list_messages", input: {} }, ctx())).toBeNull();
  });
  it("Gmail の送信は対象", () => {
    expect(checkG02({ tool: "mcp__gmail__send_message", input: {} }, ctx())?.action).toBe(
      "confirm",
    );
  });
});

describe("G-03 / G-07", () => {
  it("gh は許可がなければ確認", () => {
    expect(checkG03(bash("gh pr list"), ctx())?.action).toBe("confirm");
  });
  it("ssh の qt-muse status は読み取りとして許可 (G-07)", () => {
    expect(checkG03(bash("ssh mac02 qt-muse status abc"), ctx())?.action).toBe("allow");
  });
  it("ssh の qt-muse submit は確認", () => {
    expect(checkG03(bash("ssh mac02 qt-muse submit abc"), ctx())?.action).toBe("confirm");
  });
});

describe("G-04", () => {
  it("think ではリポジトリ内への書き込みを拒否", () => {
    const call = { tool: "Write", input: { file_path: "/repo/src/a.ts" } };
    expect(checkG04(call, ctx({ repoRoot: "/repo" }), "/repo/src/a.ts")?.action).toBe("deny");
  });
  it("スクラッチパッドは許可", () => {
    const call = { tool: "Write", input: { file_path: "/tmp/scratchpad/a.txt" } };
    expect(checkG04(call, ctx({ repoRoot: "/repo" }), "/tmp/scratchpad/a.txt")?.action).toBe(
      "allow",
    );
  });
  it("build では制限しない", () => {
    const call = { tool: "Write", input: { file_path: "/repo/src/a.ts" } };
    expect(checkG04(call, ctx({ mode: "build", repoRoot: "/repo" }), "/repo/src/a.ts")).toBeNull();
  });
});

describe("G-05", () => {
  it("git status は許可", () => {
    expect(checkG05(bash("git status"), ctx())?.action).toBe("allow");
  });
  it("find -delete は拒否", () => {
    expect(checkG05(bash("find . -delete"), ctx())?.action).toBe("deny");
  });
  it("rm は拒否", () => {
    expect(checkG05(bash("rm -rf x"), ctx())?.action).toBe("deny");
  });
});

describe("G-06", () => {
  it("quartetto への PR 作成は拒否", () => {
    const call = {
      tool: "mcp__github__create_pull_request",
      input: { owner: "sample-team", repo: "quartetto" },
    };
    expect(checkG06(call)?.action).toBe("deny");
  });
  it("他のリポジトリは対象外", () => {
    const call = {
      tool: "mcp__github__create_pull_request",
      input: { owner: "sample-team", repo: "other" },
    };
    expect(checkG06(call)).toBeNull();
  });
});

describe("G-08", () => {
  it("マージ系は常に拒否", () => {
    expect(checkG08({ tool: "mcp__github__merge_pull_request", input: {} })?.action).toBe("deny");
    expect(checkG08(bash("gh pr merge 1"))?.action).toBe("deny");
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
  });
  it("think ではデプロイを拒否", async () => {
    expect((await checkG11(bash("wrangler deploy"), ctx()))?.action).toBe("deny");
  });
  it("build で verify が通れば許可", async () => {
    const runVerify = async () => ({ ok: true, stage: "", tail: "" });
    expect(
      (await checkG11(bash("wrangler deploy"), ctx({ mode: "build", runVerify })))?.action,
    ).toBe("allow");
  });
  it("build で verify が落ちたら段階つきで拒否", async () => {
    const runVerify = async () => ({ ok: false, stage: "test", tail: "1 failed" });
    const decision = await checkG11(
      bash("git push origin main"),
      ctx({ mode: "build", runVerify }),
    );
    expect(decision?.action).toBe("deny");
    if (decision?.action === "deny") expect(decision.reason).toContain("test");
  });
  it("DP-02 の rollback は verify なしで許可", async () => {
    expect(
      (await checkG11(bash("wrangler rollback"), ctx({ mode: "build", dp02: true })))?.action,
    ).toBe("allow");
  });
});

describe("G-10 / G-12", () => {
  it("生成物の直接編集は拒否", () => {
    const call = {
      tool: "Write",
      input: { file_path: "/repo/.claude/skills/quartetto-conductor/hooks/register.ts" },
    };
    expect(checkG10(call)?.action).toBe("deny");
  });
  it("wrangler secret は常に拒否", () => {
    expect(checkG12(bash("wrangler secret put X"))?.action).toBe("deny");
  });
});

describe("tool.call の入口", () => {
  it("通常の読み取りは許可", () => {
    expect(checkToolCallSync({ tool: "Read", input: {} }, ctx(), null).action).toBe("allow");
  });
});

describe("modes (7.3)", () => {
  it("既定の期限は 30 分", () => {
    const grant = createGrant("Bash", now);
    expect(new Date(grant.expires_at).getTime() - now.getTime()).toBe(30 * 60_000);
    expect(grant.once).toBe(false);
  });
  it("--once は使うと消える", () => {
    const grant = createGrant("Bash", now, { once: true });
    expect(findGrant([grant], "Bash", now)?.id).toBe(grant.id);
    expect(consumeGrant([grant], grant.id)).toEqual([]);
  });
  it("パターンの前方一致", () => {
    const grant = createGrant("mcp__gmail__*", now);
    expect(findGrant([grant], "mcp__gmail__send_message", now)?.id).toBe(grant.id);
    expect(findGrant([grant], "Bash", now)).toBeNull();
  });
  it("revoke all で全て消える", () => {
    const grant = createGrant("Bash", now);
    expect(revokeGrants([grant], "all")).toEqual([]);
  });
  it("モード変更は人間の入力だけ (MD-05)", () => {
    expect(canHumanOnlyChange("composer")).toBe(true);
    expect(canHumanOnlyChange("plugin")).toBe(false);
  });
});
