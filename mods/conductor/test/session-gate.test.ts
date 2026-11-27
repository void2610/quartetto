import { describe, expect, it } from "vitest";
import { isQuartettoRemote } from "../src/session-gate.js";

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
