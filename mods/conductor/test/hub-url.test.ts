// FIX-25 / CM-02: Hub の URL は既定値 + 環境変数 QT_HUB_URL の上書き。userConfig は使わない
import { describe, expect, it } from "vitest";
import { DEFAULT_HUB_URL, resolveHubUrl } from "../src/hub-url.js";

describe("resolveHubUrl (FIX-25)", () => {
  it("環境変数がなければ既定値を使う", () => {
    expect(DEFAULT_HUB_URL).toBe("https://quartetto-hub.void2610.workers.dev");
    expect(resolveHubUrl(undefined)).toBe(DEFAULT_HUB_URL);
    expect(resolveHubUrl(null)).toBe(DEFAULT_HUB_URL);
    expect(resolveHubUrl("")).toBe(DEFAULT_HUB_URL);
    expect(resolveHubUrl("   ")).toBe(DEFAULT_HUB_URL);
  });

  it("環境変数があればその値を使う", () => {
    expect(resolveHubUrl("http://localhost:8787")).toBe("http://localhost:8787");
    expect(resolveHubUrl(" https://example.test/hub \n")).toBe("https://example.test/hub");
  });
});
