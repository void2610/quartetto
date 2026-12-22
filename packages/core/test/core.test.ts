import { describe, expect, it } from "vitest";
import {
  type LeaseWithContext,
  adapterKindOf,
  branchPolicyOf,
  buildBrief,
  extractQtReportRaw,
  generateId,
  isValidId,
  leaseConfigNullable,
  leaseConfigString,
  parseBriefHeaders,
  parseQtReport,
  projectPutSchema,
  requireBranchPolicy,
  satisfies,
  satisfiesAll,
  validateQtReport,
  workerHostConfigOf,
  workerLabels,
} from "../src/index.js";

describe("指示書 (9.1, FIX-11, FIX-22)", () => {
  it("報告の形式を指示書自体に埋め込み、QT-BRANCH を入れる", () => {
    const brief = buildBrief({
      lease_id: "lse_0123456789abcdef",
      task_id: "tsk_0123456789abcdef",
      branch: "work/tsk_0123456789abcdef",
      goal: "目的",
      acceptance: ["条件"],
    });
    expect(brief).toContain("QT-BRANCH: work/tsk_0123456789abcdef");
    expect(brief).toContain("```qt-report");
    expect(brief).toContain('"lease_id": "lse_0123456789abcdef"');
    expect(brief).toContain('"branch": "work/tsk_0123456789abcdef"');
    expect(brief).toContain("最大2回まで報告のやり直しを求められる");
    expect(brief).toContain("確認した既存の HEAD や URL は成果コミットとして登録しない");
    expect(brief).toContain('"text_artifact" に実測結果');
    expect(brief).toContain("実際に作った PR やコミットの URL");
    expect(brief).not.toContain("owner/repo#123");
    expect(brief).toContain(
      "返事は send_message で送らず、最後の応答に書く。Runner がセッションのログを読む",
    );
    expect(brief).not.toContain("qt/<task_id>-<slug>");
  });

  it("FIX-26: QT-PR の見出し (既定は open、direct は none) と parse の往復", () => {
    const base = {
      lease_id: "lse_0123456789abcdef",
      task_id: "tsk_0123456789abcdef",
      branch: "main",
      goal: "目的",
      acceptance: ["条件"],
    };
    expect(buildBrief(base)).toContain("QT-PR: open");
    const none = buildBrief({ ...base, pr: "none" });
    expect(none).toContain("QT-BRANCH: main");
    expect(none).toContain("QT-PR: none");
    expect(none).toContain("none なら PR を作らず、push の前に git pull --rebase する");
    expect(parseBriefHeaders(none).pr).toBe("none");
    expect(parseBriefHeaders(buildBrief(base)).pr).toBe("open");
    // 下書きで PR を出していた頃の指示書も、PR を作る指示として読む
    expect(parseBriefHeaders("QT-PR: draft\n本文").pr).toBe("open");
    expect(parseBriefHeaders("QT-LEASE: lse_x\n本文").pr).toBeNull();
  });

  it("コード作業でない指示書は、既定の制約と成果物の URL の求めを外せる", () => {
    const brief = buildBrief({
      lease_id: "lse_0123456789abcdef",
      task_id: "tsk_0123456789abcdef",
      branch: "main",
      pr: "none",
      goal: "目的",
      acceptance: ["条件"],
      constraints: ["コミット・push・PR をしない"],
      replaceDefaultConstraints: true,
      deliverableOptional: true,
    });
    expect(brief).toContain("QT-BRANCH: main");
    expect(brief).toContain("QT-PR: none");
    expect(brief).toContain("- コミット・push・PR をしない");
    expect(brief).not.toContain("ほかのブランチには push しない");
    expect(brief).not.toContain("pre-commit");
    expect(brief).toContain('"pr": null');
    expect(brief).toContain("artifacts は空でよい");
    expect(brief).not.toContain("成果物の URL を artifacts に必ず入れる");
  });

  it("send_message で <cross-session-message> に包まれ字下げされた指示書も読む", () => {
    const base = {
      lease_id: "lse_0123456789abcdef",
      task_id: "tsk_0123456789abcdef",
      branch: "work/tsk_0123456789abcdef",
      goal: "目的",
      acceptance: ["条件"],
    };
    const wrapped = `<cross-session-message from-session="session_x">\nThe following was sent...\n\n${buildBrief(
      { ...base, pr: "none" },
    )
      .split("\n")
      .map((l) => `    ${l}`)
      .join("\n")}\n</cross-session-message>`;
    const h = parseBriefHeaders(wrapped);
    expect(h.lease_id).toBe(base.lease_id);
    expect(h.task_id).toBe(base.task_id);
    expect(h.branch).toBe(base.branch);
    expect(h.pr).toBe("none");
  });
});

describe("branch_policy (PJ-04, FIX-26)", () => {
  it("branchPolicyOf は正しい形だけを読む", () => {
    expect(branchPolicyOf({ branch_policy: { mode: "direct", base: "main" } })).toEqual({
      mode: "direct",
      base: "main",
    });
    expect(branchPolicyOf({ branch_policy: { mode: "pr", base: "develop" } })).toEqual({
      mode: "pr",
      base: "develop",
    });
    expect(branchPolicyOf({})).toBeNull();
    expect(branchPolicyOf(null)).toBeNull();
    expect(branchPolicyOf({ branch_policy: { mode: "other", base: "main" } })).toBeNull();
    expect(branchPolicyOf({ branch_policy: { mode: "direct", base: "" } })).toBeNull();
    expect(branchPolicyOf({ branch_policy: "direct" })).toBeNull();
  });

  const fullProject = {
    name: "demo",
    repo: "o/demo",
    config: { branch_policy: { mode: "direct", base: "main" }, default_requires: [] },
    status: "active",
  };
  const missingPaths = (input: unknown): string[] => {
    const r = projectPutSchema.safeParse(input);
    return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
  };

  it("projectPutSchema は branch_policy・default_requires・repo・status を必須にする (補わない)", () => {
    expect(projectPutSchema.safeParse(fullProject).success).toBe(true);
    // 他の鍵はそのまま通す
    expect(
      projectPutSchema.safeParse({
        ...fullProject,
        config: { ...fullProject.config, ci_ignore_workflows: ["x"] },
      }).success,
    ).toBe(true);
    expect(missingPaths({ name: "demo" })).toEqual(
      expect.arrayContaining(["repo", "config", "status"]),
    );
    expect(missingPaths({ ...fullProject, config: { default_requires: [] } })).toEqual([
      "config.branch_policy",
    ]);
    expect(
      missingPaths({ ...fullProject, config: { branch_policy: { mode: "pr", base: "main" } } }),
    ).toEqual(["config.default_requires"]);
    expect(
      missingPaths({
        ...fullProject,
        config: { branch_policy: { mode: "sometimes", base: "main" }, default_requires: [] },
      }),
    ).toEqual(["config.branch_policy.mode"]);
    expect(
      missingPaths({
        ...fullProject,
        config: { branch_policy: { mode: "pr" }, default_requires: [] },
      }),
    ).toEqual(["config.branch_policy.base"]);
    // repo は null で「無し」を明示できる
    expect(projectPutSchema.safeParse({ ...fullProject, repo: null }).success).toBe(true);
  });

  it("requireBranchPolicy は無いときに補わずに投げる", () => {
    expect(requireBranchPolicy({ branch_policy: { mode: "pr", base: "main" } }, "p")).toEqual({
      mode: "pr",
      base: "main",
    });
    expect(() => requireBranchPolicy({}, "demo")).toThrow(/demo の config.branch_policy/);
  });
});

describe("ids (6.2)", () => {
  it("prefix + 16進16桁の ID を生成する", () => {
    for (const kind of ["task", "lease", "artifact", "utterance"] as const) {
      const id = generateId(kind);
      expect(isValidId(kind, id)).toBe(true);
    }
  });
});

describe("labels (6.7 M-01)", () => {
  it("完全一致と接頭辞で満たす", () => {
    expect(satisfies("unity:6000.0", "unity")).toBe(true);
    expect(satisfies("unity", "unity")).toBe(true);
    expect(satisfies("unityx", "unity")).toBe(false);
    expect(satisfies("os:macos", "unity")).toBe(false);
  });
  it("requires をすべて満たすときだけ true", () => {
    expect(satisfiesAll(["os:macos", "unity:6000.0"], ["os:macos", "unity"])).toBe(true);
    expect(satisfiesAll(["os:macos"], ["os:macos", "unity"])).toBe(false);
    expect(satisfiesAll([], [])).toBe(true);
  });
  it("Worker が出すものは、エージェントのできることと台のラベルを重ねずに合わせる", () => {
    const agent = { abilities: ["coding", "agent:muse"] };
    expect(workerLabels(agent, { labels: ["os:macos", "tool:unity", "coding"] })).toEqual([
      "coding",
      "agent:muse",
      "os:macos",
      "tool:unity",
    ]);
    expect(workerLabels(agent, null)).toEqual(["coding", "agent:muse"]);
  });
});
