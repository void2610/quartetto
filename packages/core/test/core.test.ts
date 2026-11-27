import { describe, expect, it } from "vitest";
import {
  RUN_STATUSES,
  canRunTransition,
  canTaskTransition,
  generateId,
  isValidId,
  parseQtReport,
  satisfies,
  satisfiesAll,
} from "../src/index.js";

describe("ids (6.2)", () => {
  it("prefix + 16進16桁の ID を生成する", () => {
    for (const kind of ["task", "run", "artifact", "memory", "agenda", "utterance"] as const) {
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

describe("run transitions (6.5)", () => {
  it("遷移表の全組み合わせ", () => {
    const allowed: Record<string, string[]> = {
      queued: ["starting", "running", "failed", "cancelled"],
      starting: ["running", "failed", "cancelled"],
      running: ["waiting_input", "review_ready", "done", "failed", "cancelled"],
      waiting_input: ["running", "failed", "cancelled"],
      review_ready: ["running", "done", "failed", "cancelled"],
      done: [],
      failed: [],
      cancelled: [],
    };
    for (const from of RUN_STATUSES) {
      for (const to of RUN_STATUSES) {
        expect(canRunTransition(from, to)).toBe(allowed[from]?.includes(to) ?? false);
      }
    }
  });
});

describe("task transitions (6.4 T-02)", () => {
  it("done / cancelled からは open にだけ戻せる", () => {
    expect(canTaskTransition("done", "open")).toBe(true);
    expect(canTaskTransition("done", "in_progress")).toBe(false);
    expect(canTaskTransition("cancelled", "open")).toBe(true);
    expect(canTaskTransition("cancelled", "review")).toBe(false);
  });
  it("それ以外は自由", () => {
    expect(canTaskTransition("open", "blocked")).toBe(true);
    expect(canTaskTransition("review", "done")).toBe(true);
    expect(canTaskTransition("in_progress", "cancelled")).toBe(true);
  });
});

describe("qt-report (8.1)", () => {
  it("ブロックを抽出して検証する", () => {
    const text = [
      "作業が終わりました。",
      "```qt-report",
      JSON.stringify({
        run_id: "run_0123456789abcdef",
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
