import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { describe, expect, it } from "vitest";
import { createAdapter } from "../src/adapters/registry.js";
import {
  NO_REPORT_MESSAGE,
  UNREADABLE_RESPONSE_MESSAGE,
  parsePrRef,
  verifyFinished,
} from "../src/adapters/verify.js";
import type { Caps } from "../src/caps.js";

const ctx: LeaseWithContext = {
  lease: {
    id: "lse_0123456789abcdef",
    agent_id: "cloud",
    task_id: "tsk_0123456789abcdef",
    external_ref: { session_id: "sess-1" },
  },
  worker: {
    id: "cloud",
    kind: "claude-cloud",
    capabilities: [],
    config: { environment_id: "env-1" },
  },
  project: { id: "demo", repo: "https://github.com/sample-team/demo", config: {} },
  task: { id: "tsk_0123456789abcdef", title: "タスク" },
};

const reportText = [
  "終わりました。",
  "```qt-report",
  JSON.stringify({
    lease_id: "lse_0123456789abcdef",
    task_id: "tsk_0123456789abcdef",
    status: "done",
    summary: "実装しました",
    pr: "sample-team/demo#7",
    branch: "qt/tsk_0123456789abcdef-work",
    questions: [],
    artifacts: [],
  }),
  "```",
].join("\n");

/** gh api の問い合わせを、種類の名前と引数にして toolImpl へ渡す。null は 404 */
function fakeCaps(toolImpl: (tool: string, input: Record<string, unknown>) => unknown): Caps {
  const ask = (path: string) => {
    const [, owner, repo, kind, id] =
      /^repos\/([^/]+)\/([^/?]+)(?:\/(\w+))?(?:\/([^?]+))?/.exec(path) ?? [];
    if (kind === "pulls")
      return toolImpl("get_pull_request", { owner, repo, pull_number: Number(id) });
    if (kind === "commits" && id) return toolImpl("get_commit", { owner, repo, sha: id });
    if (kind === "commits")
      return toolImpl("list_commits", {
        owner,
        repo,
        sha: new URLSearchParams(path.split("?")[1]).get("sha"),
        per_page: 1,
      });
    return toolImpl("get_repository", { owner, repo });
  };
  return {
    processRun: async (argv: string[]) => {
      try {
        const value = ask(argv[2] ?? "");
        return value === null || value === undefined
          ? { exitCode: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" }
          : { exitCode: 0, stdout: JSON.stringify(value), stderr: "" };
      } catch (err) {
        return { exitCode: 1, stdout: "", stderr: String(err) };
      }
    },
  } as unknown as Caps;
}

it("Claude の旧セッションは起動せず Runner 専用の CLI で実行する", () => {
  const caps = fakeCaps(() => {
    throw new Error("unexpected tool call");
  });
  expect(createAdapter(caps, "claude-cloud")).toBeNull();
  expect(createAdapter(caps, "claude-local")).toBeNull();
  expect(createAdapter(caps, "claude-api")).not.toBeNull();
  expect(createAdapter(caps, "claude-cli")).not.toBeNull();
});

describe("EX-05 検証", () => {
  it("parsePrRef", () => {
    expect(parsePrRef("sample-team/demo#7")).toEqual({
      owner: "sample-team",
      repo: "demo",
      number: 7,
    });
    expect(parsePrRef("demo#7")).toBeNull();
    expect(parsePrRef("https://github.com/sample-team-org/color-journal/pull/365")).toEqual({
      owner: "sample-team-org",
      repo: "color-journal",
      number: 365,
    });
    expect(parsePrRef("https://github.com/o/r/pull/9/files")).toEqual({
      owner: "o",
      repo: "r",
      number: 9,
    });
    expect(parsePrRef("https://github.com/o/r/issues/9")).toBeNull();
  });

  it("PR が GitHub に無ければ needs_input", async () => {
    const caps = fakeCaps(() => null);
    const status = await verifyFinished(caps.processRun, ctx, reportText);
    expect(status.state).toBe("needs_input");
  });

  it("lease_id が違えば needs_input", async () => {
    const caps = fakeCaps(() => ({ head: { ref: "qt/tsk_0123456789abcdef-work" } }));
    const bad = reportText.replace("lse_0123456789abcdef", "lse_ffffffffffffffff");
    const status = await verifyFinished(caps.processRun, ctx, bad);
    expect(status.state).toBe("needs_input");
  });

  it("FIX-22: 報告のブランチが QT-BRANCH と一致すれば finished、違えば needs_input", async () => {
    const branchCtx: LeaseWithContext = {
      ...ctx,
      lease: {
        ...ctx.lease,
        external_ref: { session_id: "sess-1", brief_branch: "work/tsk_0123456789abcdef-work" },
      },
    };
    const matching = reportText.replace(
      "qt/tsk_0123456789abcdef-work",
      "work/tsk_0123456789abcdef-work",
    );
    const capsOk = fakeCaps(() => ({ head: { ref: "work/tsk_0123456789abcdef-work" } }));
    expect((await verifyFinished(capsOk.processRun, branchCtx, matching)).state).toBe("finished");
    const capsNg = fakeCaps(() => ({ head: { ref: "qt/tsk_0123456789abcdef-work" } }));
    const ng = await verifyFinished(capsNg.processRun, branchCtx, reportText);
    expect(ng.state).toBe("needs_input");
    if (ng.state === "needs_input") {
      expect(ng.questions.join(" ")).toContain("QT-BRANCH");
    }
  });

  it("途中でブランチを指示し直し brief_branch を更新すれば、新しいブランチの報告が通る (qt_exec_set_branch)", async () => {
    const withBranch = (brief_branch: string): LeaseWithContext => ({
      ...ctx,
      lease: { ...ctx.lease, external_ref: { session_id: "sess-1", brief_branch } },
    });
    // `<QT-BRANCH>-` で始まる別名は自動で受け入れるので、ここは前が合わない名前で確かめる
    const text = reportText.replace(
      "qt/tsk_0123456789abcdef-work",
      "qt/tsk_0123456789abcdef-cause",
    );
    const caps = fakeCaps(() => ({ head: { ref: "qt/tsk_0123456789abcdef-cause" } }));
    const before = await verifyFinished(
      caps.processRun,
      withBranch("work/tsk_0123456789abcdef"),
      text,
    );
    expect(before.state).toBe("needs_input");
    const after = await verifyFinished(
      caps.processRun,
      withBranch("qt/tsk_0123456789abcdef-cause"),
      text,
    );
    expect(after.state).toBe("finished");
  });

  it("(b) 報告のブランチが QT-BRANCH と同じ名前なら、今までどおり finished", async () => {
    const branchCtx: LeaseWithContext = {
      ...ctx,
      lease: {
        ...ctx.lease,
        external_ref: { session_id: "sess-1", brief_branch: "work/tsk_0123456789abcdef" },
      },
    };
    const text = reportText.replace("qt/tsk_0123456789abcdef-work", "work/tsk_0123456789abcdef");
    const caps = fakeCaps(() => ({ head: { ref: "work/tsk_0123456789abcdef" } }));
    expect((await verifyFinished(caps.processRun, branchCtx, text)).state).toBe("finished");
  });

  it("(c) 報告のブランチの前が QT-BRANCH と合わない別の名前なら needs_input のまま", async () => {
    const branchCtx: LeaseWithContext = {
      ...ctx,
      lease: {
        ...ctx.lease,
        external_ref: { session_id: "sess-1", brief_branch: "work/tsk_0123456789abcdef" },
      },
    };
    const text = reportText.replace("qt/tsk_0123456789abcdef-work", "work/tsk_other");
    const caps = fakeCaps(() => ({ head: { ref: "work/tsk_other" } }));
    const ng = await verifyFinished(caps.processRun, branchCtx, text);
    expect(ng.state).toBe("needs_input");
    if (ng.state === "needs_input") {
      expect(ng.questions.join(" ")).toContain("QT-BRANCH");
    }
  });

  it("FIX-26 (EX-05): QT-PR: none では報告のコミットが base に実在すれば finished", async () => {
    const noneCtx: LeaseWithContext = {
      ...ctx,
      lease: {
        ...ctx.lease,
        external_ref: { session_id: "sess-1", brief_branch: "main", brief_pr: "none" },
      },
      project: {
        id: "demo",
        repo: "https://github.com/sample-team/demo",
        config: { branch_policy: { mode: "direct", base: "main" } },
      },
    };
    const noneReport = [
      "終わりました。",
      "```qt-report",
      JSON.stringify({
        lease_id: "lse_0123456789abcdef",
        task_id: "tsk_0123456789abcdef",
        status: "done",
        summary: "直接 push しました",
        pr: null,
        branch: "main",
        questions: [],
        artifacts: [{ kind: "commit", ref: "bbbb2222" }],
      }),
      "```",
    ].join("\n");
    const git = (tool: string, input: Record<string, unknown>) => {
      if (tool.endsWith("list_commits")) return [{ sha: "aaaa1111" }];
      if (tool.endsWith("get_commit")) {
        if (input.sha === "aaaa1111") return { parents: [{ sha: "bbbb2222" }] };
        return { parents: [] };
      }
      throw new Error(`unexpected ${tool}`);
    };
    expect((await verifyFinished(fakeCaps(git).processRun, noneCtx, noneReport)).state).toBe(
      "finished",
    );
    // base に無いコミットは needs_input
    const missing = noneReport.replace("bbbb2222", "cccc3333");
    const ng = await verifyFinished(fakeCaps(git).processRun, noneCtx, missing);
    expect(ng.state).toBe("needs_input");
    if (ng.state === "needs_input") expect(ng.questions.join(" ")).toContain("EX-05");
    // 種類 url で書かれたコミットの URL も、base に無ければ needs_input
    const asUrl = (sha: string) =>
      noneReport.replace(
        '{"kind":"commit","ref":"bbbb2222"}',
        `{"kind":"url","ref":"https://github.com/sample-team/demo/commit/${sha}"}`,
      );
    expect((await verifyFinished(fakeCaps(git).processRun, noneCtx, asUrl("bbbb2222"))).state).toBe(
      "finished",
    );
    const urlMissing = await verifyFinished(fakeCaps(git).processRun, noneCtx, asUrl("cccc3333"));
    expect(urlMissing.state).toBe("needs_input");
    if (urlMissing.state === "needs_input") {
      expect(urlMissing.questions.join(" ")).toContain("EX-05");
    }
    // QT-PR: none で PR が報告されたら needs_input (EX-02)
    const withPr = noneReport.replace('"pr":null', '"pr":"sample-team/demo#7"');
    expect((await verifyFinished(fakeCaps(git).processRun, noneCtx, withPr)).state).toBe(
      "needs_input",
    );
  });

  it("QT-PR: none で QT-BRANCH が作業の枝なら、報告のコミットをその枝で確かめる", async () => {
    const branchCtx: LeaseWithContext = {
      ...ctx,
      lease: {
        ...ctx.lease,
        external_ref: {
          session_id: "sess-1",
          brief_branch: "work/tsk_0123456789abcdef",
          brief_pr: "none",
        },
      },
      project: {
        id: "demo",
        repo: "https://github.com/sample-team/demo",
        config: { branch_policy: { mode: "direct", base: "main" } },
      },
    };
    const report = [
      "```qt-report",
      JSON.stringify({
        lease_id: "lse_0123456789abcdef",
        task_id: "tsk_0123456789abcdef",
        status: "done",
        summary: "枝に push しました",
        branch: "work/tsk_0123456789abcdef",
        questions: [],
        artifacts: [{ kind: "commit", ref: "bbbb2222" }],
      }),
      "```",
    ].join("\n");
    const listed: unknown[] = [];
    const git = (tool: string, input: Record<string, unknown>) => {
      if (tool.endsWith("list_commits")) {
        listed.push(input.sha);
        return [{ sha: "bbbb2222" }];
      }
      throw new Error(`unexpected ${tool}`);
    };
    expect((await verifyFinished(fakeCaps(git).processRun, branchCtx, report)).state).toBe(
      "finished",
    );
    expect(listed).toEqual(["work/tsk_0123456789abcdef"]);
  });

  it("EX-05: コミットの URL が指すリポジトリで確かめる (プロジェクトは作業ブランチ、別は既定のブランチ)", async () => {
    const branchCtx: LeaseWithContext = {
      ...ctx,
      lease: {
        ...ctx.lease,
        external_ref: {
          session_id: "sess-1",
          brief_branch: "work/tsk_0123456789abcdef",
          brief_pr: "none",
        },
      },
      project: {
        id: "demo",
        repo: "https://github.com/sample-team/demo",
        config: { branch_policy: { mode: "direct", base: "main" } },
      },
    };
    const report = (ref: string) =>
      [
        "```qt-report",
        JSON.stringify({
          lease_id: "lse_0123456789abcdef",
          task_id: "tsk_0123456789abcdef",
          status: "done",
          summary: "push しました",
          branch: "work/tsk_0123456789abcdef",
          questions: [],
          artifacts: [{ kind: "commit", ref }],
        }),
        "```",
      ].join("\n");
    // demo の作業ブランチと nix-config の main のどちらも、先端 aaaa1111 の親が bbbb2222
    const listed: string[] = [];
    const git = (tool: string, input: Record<string, unknown>) => {
      if (tool.endsWith("get_repository")) {
        expect(`${input.owner}/${input.repo}`).toBe("sample-team/nix-config");
        return { default_branch: "main" };
      }
      if (tool.endsWith("list_commits")) {
        listed.push(`${input.owner}/${input.repo}@${input.sha}`);
        return [{ sha: "aaaa1111" }];
      }
      if (tool.endsWith("get_commit")) {
        return input.sha === "aaaa1111" ? { parents: [{ sha: "bbbb2222" }] } : { parents: [] };
      }
      throw new Error(`unexpected ${tool}`);
    };
    const caps = fakeCaps(git);
    // プロジェクトのリポジトリの作業ブランチにあるコミットは通り、無いものは断る
    expect(
      (
        await verifyFinished(
          caps.processRun,
          branchCtx,
          report("https://github.com/sample-team/demo/commit/bbbb2222"),
        )
      ).state,
    ).toBe("finished");
    const demoMissing = await verifyFinished(
      caps.processRun,
      branchCtx,
      report("https://github.com/sample-team/demo/commit/cccc3333"),
    );
    expect(demoMissing.state).toBe("needs_input");
    if (demoMissing.state === "needs_input") {
      expect(demoMissing.questions.join(" ")).toContain(
        "sample-team/demo の work/tsk_0123456789abcdef",
      );
    }
    // 別のリポジトリ (nix-config) の既定のブランチにあるコミットは、作業ブランチを見ずに通る
    listed.length = 0;
    expect(
      (
        await verifyFinished(
          caps.processRun,
          branchCtx,
          report("https://github.com/sample-team/nix-config/commit/bbbb2222"),
        )
      ).state,
    ).toBe("finished");
    expect(listed).toEqual(["sample-team/nix-config@main"]);
    // そのリポジトリに無いコミットは、見たリポジトリとブランチを書いて断る
    const otherMissing = await verifyFinished(
      caps.processRun,
      branchCtx,
      report("https://github.com/sample-team/nix-config/commit/cccc3333"),
    );
    expect(otherMissing.state).toBe("needs_input");
    if (otherMissing.state === "needs_input") {
      expect(otherMissing.questions.join(" ")).toContain("sample-team/nix-config の main");
      expect(otherMissing.questions.join(" ")).toContain("EX-05");
    }
  });
});

describe("応答の本文が読めないとき", () => {
  it("Worker への催促の文ではなく、Runner が直す文を返す", async () => {
    const out = await verifyFinished(fakeCaps(() => null).processRun, ctx, "   ");
    expect(out).toEqual({ state: "needs_input", questions: [UNREADABLE_RESPONSE_MESSAGE] });
    expect(JSON.stringify(out)).not.toContain(NO_REPORT_MESSAGE);
  });
});
