import { describe, expect, it } from "vitest";
import { isQuartettoRemote } from "../src/session-gate.js";

describe("CM-04 のリポジトリ判定", () => {
  it("void2610/quartetto の各形式を認める", () => {
    expect(isQuartettoRemote("https://github.com/void2610/quartetto")).toBe(true);
    expect(isQuartettoRemote("https://github.com/void2610/quartetto.git")).toBe(true);
    expect(isQuartettoRemote("git@github.com:void2610/quartetto.git")).toBe(true);
    expect(isQuartettoRemote("github:void2610/quartetto.git")).toBe(true);
    expect(isQuartettoRemote("https://github.com/void2610/quartetto\n")).toBe(true);
  });

  it("それ以外は認めない", () => {
    expect(isQuartettoRemote("https://github.com/void2610/other")).toBe(false);
    expect(isQuartettoRemote("https://github.com/other/quartetto")).toBe(false);
    expect(isQuartettoRemote("https://github.com/void2610/quartetto-fork")).toBe(false);
    expect(isQuartettoRemote("")).toBe(false);
  });
});
