import { describe, expect, it } from "vitest";
import {
  buildBrief,
  generateId,
  isTaskStatusLabel,
  isValidId,
  parseQtReport,
  satisfies,
  satisfiesAll,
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
  it("ブロックが無ければ null", () => {
    expect(parseQtReport("報告なし")).toBeNull();
  });
  it("形式が壊れていれば null", () => {
    expect(parseQtReport("```qt-report\n{bad json}\n```")).toBeNull();
  });
});
