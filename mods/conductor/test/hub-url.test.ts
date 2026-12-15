import { describe, expect, it } from "vitest";
import { resolveHubUrl } from "../src/hub-url.js";

describe("Conductor と Worker の Hub", () => {
  it("接続先が欠けていれば処理を止める", () => {
    for (const url of [undefined, null, "", "   "])
      expect(() => resolveHubUrl(url)).toThrow("QT_HUB_URL");
  });

  it("接続先を正規化し、認証情報やシェル展開を含む値を使わない", () => {
    expect(resolveHubUrl("http://localhost:8787")).toBe("http://localhost:8787");
    expect(resolveHubUrl(" https://example.test/ \n")).toBe("https://example.test");
    for (const url of [
      "https://user@host.test",
      "https://host.test/hub",
      "https://$(id).example",
      "http://host.test",
    ])
      expect(() => resolveHubUrl(url)).toThrow();
  });
});
