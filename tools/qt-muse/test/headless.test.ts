import { describe, expect, it } from "vitest";
import { copiesProfileEntry, resolveBrowser, resolveHeadless } from "../src/driver.js";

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

describe("resolveBrowser", () => {
  it("QT_MUSE_CHROME が無ければ Playwright の chrome の channel を使う", () => {
    expect(resolveBrowser({})).toEqual({ channel: "chrome" });
    expect(resolveBrowser({ QT_MUSE_CHROME: " " })).toEqual({ channel: "chrome" });
  });

  it("QT_MUSE_CHROME があればその場所のブラウザを使う", () => {
    expect(
      resolveBrowser({ QT_MUSE_CHROME: "/run/current-system/sw/bin/google-chrome-stable" }),
    ).toEqual({ executablePath: "/run/current-system/sw/bin/google-chrome-stable" });
  });
});

describe("copiesProfileEntry", () => {
  it("OS ごとの鍵で暗号化された Cookie・パスワードと、キャッシュ・使用中の印は写さない", () => {
    for (const rel of [
      "SingletonLock",
      "Default/Cookies",
      "Default/Cookies-journal",
      "Default/Login Data",
      "Default/Cache/Cache_Data/f_000001",
      "Default/Code Cache/js/index",
      "GrShaderCache",
    ]) {
      expect(copiesProfileEntry(rel)).toBe(false);
    }
  });

  it("ログインの状態を持つ Local Storage・IndexedDB と設定は写す", () => {
    for (const rel of [
      "",
      "Default",
      "Default/Local Storage/leveldb/000003.log",
      "Default/IndexedDB/https_muse.ai_0.indexeddb.leveldb/CURRENT",
      "Default/Preferences",
      "Local State",
    ]) {
      expect(copiesProfileEntry(rel)).toBe(true);
    }
  });
});
