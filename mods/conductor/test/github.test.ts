// FIX-32 (4): GitHub の MCP が無いローカルの Conductor では、EX-05 / PR-01 の確認を gh で行う
import type { LeaseWithContext } from "@quartetto/core/pure/executor";
import { describe, expect, it } from "vitest";
import type { ProcessRun, ToolCall } from "../src/caps.js";
import { createGithubReader } from "../src/executors/github.js";
import { commitShaOf, parseCommitUrl, verifyFinished } from "../src/executors/verify.js";

type RunResult = Awaited<ReturnType<ProcessRun>>;

function result(exitCode: number, stdout: string, stderr = ""): RunResult {
  return { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false };
}

/** GitHub の MCP が無いセッション: $.tool.call はツール名が無いと reject する */
const noMcp: ToolCall = async (input) => {
  throw new Error(`no tool named ${input.tool}`);
};

function ghRun(routes: Record<string, RunResult>): { run: ProcessRun; calls: string[][] } {
  const calls: string[][] = [];
  const run = (async (argv: string[]) => {
    calls.push(argv);
    const path = argv[2] ?? "";
    return routes[path] ?? result(1, "", "gh: Not Found (HTTP 404)");
  }) as unknown as ProcessRun;
  return { run, calls };
}

describe("createGithubReader (FIX-32 (4))", () => {
  it("MCP が答えれば MCP の結果を使い、gh は呼ばない", async () => {
    const tools: string[] = [];
    const mcp: ToolCall = async (input) => {
      tools.push(input.tool);
      return { result: [{ type: "text", text: JSON.stringify({ head: { ref: "work/x" } }) }] };
    };
    const { run, calls } = ghRun({});
    const read = await createGithubReader(mcp, run).getPullRequest("sample-team", "demo", 7);
    expect(read).toEqual({ found: true, value: { head: { ref: "work/x" } } });
    expect(tools).toEqual(["mcp__github__get_pull_request"]);
    expect(calls).toHaveLength(0);
  });

  it("MCP のツールが無ければ gh api で同じ REST の形を読む", async () => {
    const { run, calls } = ghRun({
      "repos/sample-team/demo/pulls/7": result(0, JSON.stringify({ head: { ref: "work/x" } })),
    });
    const read = await createGithubReader(noMcp, run).getPullRequest("sample-team", "demo", 7);
    expect(read).toEqual({ found: true, value: { head: { ref: "work/x" } } });
    expect(calls).toEqual([["gh", "api", "repos/sample-team/demo/pulls/7"]]);
  });

  it("MCP が拒否 ({ deny }) を返したときも gh に回す", async () => {
    const denied: ToolCall = async () => ({ deny: "blocked" });
    const { run, calls } = ghRun({
      "repos/sample-team/demo/commits/aaaa1111": result(0, JSON.stringify({ parents: [] })),
    });
    const read = await createGithubReader(denied, run).getCommit("sample-team", "demo", "aaaa1111");
    expect(read.found).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("base の先端は commits?sha=<base>&per_page=1 で、ブランチ名はエンコードする", async () => {
    const { run, calls } = ghRun({
      "repos/sample-team/demo/commits?sha=release%2F1.0&per_page=1": result(
        0,
        JSON.stringify([{ sha: "aaaa1111" }]),
      ),
    });
    const read = await createGithubReader(noMcp, run).listCommits(
      "sample-team",
      "demo",
      "release/1.0",
    );
    expect(read).toEqual({ found: true, value: [{ sha: "aaaa1111" }] });
    expect(calls[0]).toEqual([
      "gh",
      "api",
      "repos/sample-team/demo/commits?sha=release%2F1.0&per_page=1",
    ]);
  });

  it("リポジトリは repos/<owner>/<repo> で読み、既定のブランチ名が取れる", async () => {
    const { run, calls } = ghRun({
      "repos/sample-team/nix-config": result(0, JSON.stringify({ default_branch: "main" })),
    });
    const read = await createGithubReader(noMcp, run).getRepository("sample-team", "nix-config");
    expect(read).toEqual({ found: true, value: { default_branch: "main" } });
    expect(calls).toEqual([["gh", "api", "repos/sample-team/nix-config"]]);
  });

  it("gh の 404 は not_found、それ以外の失敗は error", async () => {
    const notFound = ghRun({});
    expect(
      await createGithubReader(noMcp, notFound.run).getPullRequest("sample-team", "demo", 9),
    ).toMatchObject({ found: false, reason: "not_found" });
    const authFail = ghRun({
      "repos/sample-team/demo/pulls/9": result(
        4,
        "",
        "To get started with GitHub CLI, please run:  gh auth login",
      ),
    });
    expect(
      await createGithubReader(noMcp, authFail.run).getPullRequest("sample-team", "demo", 9),
    ).toMatchObject({ found: false, reason: "error" });
  });

  it("gh も無ければ error (MCP も gh も使えない)", async () => {
    expect(await createGithubReader(noMcp).getPullRequest("sample-team", "demo", 9)).toMatchObject({
      found: false,
      reason: "error",
    });
    const missing = (async () => {
      throw new Error("ENOENT gh");
    }) as unknown as ProcessRun;
    expect(
      await createGithubReader(noMcp, missing).getPullRequest("sample-team", "demo", 9),
    ).toMatchObject({ found: false, reason: "error" });
  });

  it("API のパスを外れる参照は MCP にも gh にも渡さない", async () => {
    const tools: string[] = [];
    const mcp: ToolCall = async (input) => {
      tools.push(input.tool);
      return {};
    };
    const { run, calls } = ghRun({});
    const reader = createGithubReader(mcp, run);
    expect((await reader.getCommit("sample-team", "demo", "../../user")).found).toBe(false);
    expect((await reader.getPullRequest("sample-team/x", "demo", 1)).found).toBe(false);
    expect((await reader.listCommits("sample-team", "demo", "main?x=1")).found).toBe(false);
    expect((await reader.getRepository("sample-team", "../demo")).found).toBe(false);
    expect(tools).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });
});

describe("verifyFinished を gh で (FIX-32 (4), EX-05)", () => {
  const ctx: LeaseWithContext = {
    lease: {
      id: "lse_0123456789abcdef",
      executor_id: "mac-b",
      task_id: "tsk_0123456789abcdef",
      external_ref: { session_id: "s", brief_branch: "work/fix" },
    },
    executor: {
      id: "mac-b",
      kind: "claude-local",
      capabilities: [],
      config: { ssh_host: "mac-b" },
    },
    project: { id: "demo", repo: "https://github.com/sample-team/demo", config: {} },
    task: { id: "tsk_0123456789abcdef", title: "直す" },
  };
  const report = (fields: Record<string, unknown>) =>
    [
      "```qt-report",
      JSON.stringify({
        lease_id: "lse_0123456789abcdef",
        task_id: "tsk_0123456789abcdef",
        status: "done",
        summary: "直しました",
        pr: "sample-team/demo#7",
        branch: "work/fix",
        questions: [],
        artifacts: [],
        ...fields,
      }),
      "```",
    ].join("\n");

  it("PR が gh で見つかり head が QT-BRANCH と一致すれば finished", async () => {
    const { run } = ghRun({
      "repos/sample-team/demo/pulls/7": result(0, JSON.stringify({ head: { ref: "work/fix" } })),
    });
    expect((await verifyFinished(noMcp, ctx, report({}), run)).state).toBe("finished");
  });

  it("gh で head が違えば needs_input、404 は「見つかりません」", async () => {
    const other = ghRun({
      "repos/sample-team/demo/pulls/7": result(0, JSON.stringify({ head: { ref: "other" } })),
    });
    const ng = await verifyFinished(noMcp, ctx, report({}), other.run);
    expect(ng.state).toBe("needs_input");
    const missing = await verifyFinished(noMcp, ctx, report({}), ghRun({}).run);
    expect(missing.state).toBe("needs_input");
    if (missing.state === "needs_input") {
      expect(missing.questions.join(" ")).toContain("見つかりません");
    }
  });

  it("gh が認証切れなどで失敗したら「確認できませんでした」と理由を返す", async () => {
    const { run } = ghRun({
      "repos/sample-team/demo/pulls/7": result(4, "", "gh auth login"),
    });
    const status = await verifyFinished(noMcp, ctx, report({}), run);
    expect(status.state).toBe("needs_input");
    if (status.state === "needs_input") {
      expect(status.questions.join(" ")).toContain("確認できませんでした (gh auth login)");
    }
  });

  it("QT-PR: none の照合 (base に実在するコミット) も gh でたどれる", async () => {
    const noneCtx: LeaseWithContext = {
      ...ctx,
      lease: {
        ...ctx.lease,
        external_ref: { session_id: "s", brief_branch: "main", brief_pr: "none" },
      },
      project: { ...ctx.project, config: { branch_policy: { mode: "direct", base: "main" } } },
    };
    const { run } = ghRun({
      "repos/sample-team/demo/commits?sha=main&per_page=1": result(
        0,
        JSON.stringify([{ sha: "aaaa1111" }]),
      ),
      "repos/sample-team/demo/commits/aaaa1111": result(
        0,
        JSON.stringify({ parents: [{ sha: "bbbb2222" }] }),
      ),
      "repos/sample-team/demo/commits/bbbb2222": result(0, JSON.stringify({ parents: [] })),
    });
    const ok = report({
      pr: null,
      branch: "main",
      artifacts: [{ kind: "commit", ref: "bbbb2222" }],
    });
    expect((await verifyFinished(noMcp, noneCtx, ok, run)).state).toBe("finished");
    const ng = report({
      pr: null,
      branch: "main",
      artifacts: [{ kind: "commit", ref: "cccc3333" }],
    });
    expect((await verifyFinished(noMcp, noneCtx, ng, run)).state).toBe("needs_input");
    // 完了の関門が求めるコミットの URL でも、sha を取り出して確かめる
    const byUrl = report({
      pr: null,
      branch: "main",
      artifacts: [{ kind: "commit", ref: "https://github.com/sample-team/demo/commit/bbbb2222" }],
    });
    expect((await verifyFinished(noMcp, noneCtx, byUrl, run)).state).toBe("finished");
  });

  it("commitShaOf は sha とコミットの URL を sha にそろえ、それ以外は null を返す", () => {
    expect(commitShaOf("ABCD1234")).toBe("abcd1234");
    expect(commitShaOf("https://github.com/o/r/commit/5e3d4be64b12dcff")).toBe("5e3d4be64b12dcff");
    expect(commitShaOf("https://github.com/o/r/commit/5e3d4be?diff=split")).toBe("5e3d4be");
    expect(commitShaOf("https://github.com/o/r/pull/3")).toBeNull();
    expect(commitShaOf("main")).toBeNull();
    expect(parseCommitUrl("https://github.com/sample-team/nix-config/commit/ABCD1234")).toEqual({
      owner: "sample-team",
      repo: "nix-config",
      sha: "abcd1234",
    });
    expect(parseCommitUrl("abcd1234")).toBeNull();
  });
});
