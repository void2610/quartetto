import { describe, expect, it } from "vitest";
import { isQuartettoRemote, isWorkerBrief } from "../src/session-gate.js";

describe("Worker の指示書の判定", () => {
  it("QT-LEASE 行のある指示書は Worker", () => {
    expect(isWorkerBrief("QT-LEASE: lse_0123456789abcdef\nQT-TASK: none\n# 目的\nx")).toBe(true);
    expect(isWorkerBrief("前置き\nQT-LEASE: lse_0123456789abcdef\n")).toBe(true);
  });

  it("行頭の QT-LEASE と値がなければ Worker ではない", () => {
    expect(isWorkerBrief("指示書の QT-LEASE: について教えて")).toBe(false);
    expect(isWorkerBrief("QT-LEASE:\n")).toBe(false);
    expect(isWorkerBrief("普通の指示です")).toBe(false);
  });
});

describe("CM-04 のリポジトリ判定", () => {
  it("sample-team/quartetto の各形式を認める", () => {
    expect(isQuartettoRemote("https://github.com/sample-team/quartetto")).toBe(true);
    expect(isQuartettoRemote("https://github.com/sample-team/quartetto.git")).toBe(true);
    expect(isQuartettoRemote("git@github.com:sample-team/quartetto.git")).toBe(true);
    expect(isQuartettoRemote("github:sample-team/quartetto.git")).toBe(true);
    expect(isQuartettoRemote("https://github.com/sample-team/quartetto\n")).toBe(true);
  });

  it("それ以外は認めない", () => {
    expect(isQuartettoRemote("https://github.com/sample-team/other")).toBe(false);
    expect(isQuartettoRemote("https://github.com/other/quartetto")).toBe(false);
    expect(isQuartettoRemote("https://github.com/sample-team/quartetto-fork")).toBe(false);
    expect(isQuartettoRemote("")).toBe(false);
  });
});
