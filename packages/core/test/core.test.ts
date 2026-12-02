import { describe, expect, it } from "vitest";
import {
  branchPolicyOf,
  buildBrief,
  extractQtReportRaw,
  generateId,
  isTaskStatusLabel,
  isValidId,
  parseBriefHeaders,
  parseQtReport,
  projectPutSchema,
  satisfies,
  satisfiesAll,
  validateQtReport,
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
    expect(brief).toContain(
      "返事は send_message で送らず、最後の応答に書く。Conductor はセッションのログを読む",
    );
    expect(brief).not.toContain("qt/<task_id>-<slug>");
  });

  it("FIX-26: QT-PR の見出し (既定は draft、direct は none) と parse の往復", () => {
    const base = {
      lease_id: "lse_0123456789abcdef",
      task_id: "tsk_0123456789abcdef",
      branch: "main",
      goal: "目的",
      acceptance: ["条件"],
    };
    expect(buildBrief(base)).toContain("QT-PR: draft");
    const none = buildBrief({ ...base, pr: "none" });
    expect(none).toContain("QT-BRANCH: main");
    expect(none).toContain("QT-PR: none");
    expect(none).toContain("none なら PR を作らず、push の前に git pull --rebase する");
    expect(parseBriefHeaders(none).pr).toBe("none");
    expect(parseBriefHeaders(buildBrief(base)).pr).toBe("draft");
    expect(parseBriefHeaders("QT-LEASE: lse_x\n本文").pr).toBeNull();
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

  it("projectPutSchema は branch_policy の形を検証する", () => {
    expect(
      projectPutSchema.safeParse({
        name: "demo",
        config: { branch_policy: { mode: "direct", base: "main" } },
      }).success,
    ).toBe(true);
    expect(projectPutSchema.safeParse({ name: "demo" }).success).toBe(true);
    expect(projectPutSchema.safeParse({ name: "demo", config: { other: 1 } }).success).toBe(true);
    expect(
      projectPutSchema.safeParse({
        name: "demo",
        config: { branch_policy: { mode: "sometimes", base: "main" } },
      }).success,
    ).toBe(false);
    expect(
      projectPutSchema.safeParse({ name: "demo", config: { branch_policy: { mode: "pr" } } })
        .success,
    ).toBe(false);
  });
});

describe("ids (6.2)", () => {
  it("prefix + 16進16桁の ID を生成する", () => {
    for (const kind of ["task", "lease", "artifact", "memory", "agenda", "utterance"] as const) {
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
});

describe("task status label (6.2)", () => {
  it("自由なラベルを受け付け、形式だけを検証する", () => {
    expect(isTaskStatusLabel("open")).toBe(true);
    expect(isTaskStatusLabel("in_progress")).toBe(true);
    expect(isTaskStatusLabel("waiting-human")).toBe(true);
    expect(isTaskStatusLabel("Open")).toBe(false);
    expect(isTaskStatusLabel("")).toBe(false);
    expect(isTaskStatusLabel("a".repeat(33))).toBe(false);
  });
});

describe("qt-report (8.1)", () => {
  it("ブロックを抽出して検証する", () => {
    const text = [
      "作業が終わりました。",
      "```qt-report",
      JSON.stringify({
        lease_id: "lse_0123456789abcdef",
        task_id: "tsk_0123456789abcdef",
        status: "done",
        summary: "実装しました",
        pr: "sample-team/example#1",
        branch: "qt/tsk_0123456789abcdef-work",
        questions: [],
        artifacts: [],
      }),
      "```",
    ].join("\n");
    const report = parseQtReport(text);
    expect(report?.status).toBe("done");
    expect(report?.pr).toBe("sample-team/example#1");
  });
  it("成果物が文字列だけでも報告を捨てず、URL とファイルに分けて読む", () => {
    const report = validateQtReport({
      lease_id: "lse_0123456789abcdef",
      task_id: "tsk_0123456789abcdef",
      status: "done",
      summary: "実装しました",
      artifacts: ["https://github.com/o/r/pull/1", "Docs/pr/shot.png"],
    });
    expect(report?.artifacts).toEqual([
      { kind: "url", ref: "https://github.com/o/r/pull/1" },
      { kind: "file", ref: "Docs/pr/shot.png" },
    ]);
  });
  it("FIX-44: 画面の形 (囲みが崩れ、キーの間に空行) からも取り出す", () => {
    const text = [
      "作業が終わりました。",
      "qt-report",
      "{",
      '  "lease_id": "lse_0123456789abcdef",',
      "",
      '  "task_id": "tsk_0123456789abcdef",',
      "",
      '  "status": "done",',
      "",
      '  "summary": "実装しました",',
      "",
      '  "pr": null,',
      "",
      '  "branch": "main",',
      "",
      '  "questions": [],',
      "",
      '  "artifacts": []',
      "}",
    ].join("\n");
    const report = parseQtReport(text);
    expect(report?.status).toBe("done");
    expect(report?.summary).toBe("実装しました");
    expect(extractQtReportRaw(text)).toContain('"lease_id"');
  });
  it("ブロックが無ければ null", () => {
    expect(parseQtReport("報告なし")).toBeNull();
  });
  it("形式が壊れていれば null", () => {
    expect(parseQtReport("```qt-report\n{bad json}\n```")).toBeNull();
  });
});

import { buildDreamingProposals } from "../src/pure/dreaming.js";
describe("dreaming の提案 (conductor-memory)", () => {
  const base = {
    scope: "global",
    kind: "fact",
    source_kind: "human" as const,
    created_at: "2026-12-01T00:00:00Z",
    last_used_at: null,
  };
  it("正規化して一致する重複は自動統合の提案になる", () => {
    const proposals = buildDreamingProposals([
      { ...base, id: "mem_a", content: "同じ事実です", updated_at: "2026-12-01T00:00:00Z" },
      { ...base, id: "mem_b", content: "同じ事実です。", updated_at: "2026-12-02T00:00:00Z" },
    ]);
    const merges = proposals.filter((p) => p.type === "merge_duplicate");
    expect(merges).toHaveLength(1);
    expect(merges[0]).toMatchObject({ auto: true, keepId: "mem_b", dropId: "mem_a" });
  });
  it("lesson は昇格候補として承認制で出る", () => {
    const proposals = buildDreamingProposals([
      {
        ...base,
        id: "mem_l",
        kind: "lesson",
        content: "教訓です",
        updated_at: "2026-12-02T00:00:00Z",
      },
    ]);
    expect(proposals.some((p) => p.type === "promotion_candidate" && !p.auto)).toBe(true);
  });
});
