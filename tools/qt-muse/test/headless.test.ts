import { describe, expect, it } from "vitest";
import { resolveHeadless } from "../src/driver.js";

describe("resolveHeadless (FIX-31: QT_MUSE_HEADFUL による切り替え)", () => {
  it("環境変数が無ければ headless", () => {
    expect(resolveHeadless({})).toBe(true);
  });

  it("QT_MUSE_HEADFUL=1 のときだけ画面あり", () => {
    expect(resolveHeadless({ QT_MUSE_HEADFUL: "1" })).toBe(false);
  });

  it("1 以外の値では headless のまま", () => {
    expect(resolveHeadless({ QT_MUSE_HEADFUL: "0" })).toBe(true);
    expect(resolveHeadless({ QT_MUSE_HEADFUL: "true" })).toBe(true);
    expect(resolveHeadless({ QT_MUSE_HEADFUL: "" })).toBe(true);
  });
});
