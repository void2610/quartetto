import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { init, paths } from "../src/config.js";
import { providerPlan, saveKey } from "../src/provider.js";

it("実行する端末の API キーだけを書き、上書きは明示する", async () => {
  const env = { HOME: mkdtempSync(join(tmpdir(), "qt provider-")) };
  try {
    init(env, ["--repo", "example/fork"]);
    const put = (key: string, replace = false) =>
      saveKey(env, "test-api", Readable.from([Buffer.from(key)]), replace);
    const file = join(paths(env).dir, "providers/test-api");
    await put("test-only\n");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toBe("test-only\n");
    await expect(put("other")).rejects.toThrow("既存");
    await expect(put("first\nsecond", true)).rejects.toThrow("1 件");
    await expect(put("a".repeat(20000), true)).rejects.toThrow("長すぎ");
    expect(readFileSync(file, "utf8")).toBe("test-only\n");
    await put("other", true);
    expect(readFileSync(file, "utf8")).toBe("other\n");
    for (const f of [paths(env).file, paths(env).instance])
      expect(readFileSync(f, "utf8")).not.toContain("test-only");
  } finally {
    rmSync(env.HOME, { recursive: true, force: true });
  }
});

it("端末の鍵の流用や URL への秘密情報の混入を防ぐ", () => {
  for (const name of ["hub", "relay", "request", "runner", "admin", "../id"])
    expect(() => providerPlan(name, [])).toThrow();
  for (const url of [
    "http://example.org",
    "https://user@example.org",
    "https://example.org/api?token=abc",
    "https://example.org/#foo",
    "file:///etc/hosts",
  ])
    expect(() => providerPlan("api", ["--base-url", url, "--model", "sample"])).toThrow(
      "--base-url",
    );
  expect(() => providerPlan("api", ["--base-url", "https://example.org/api"])).toThrow("--model");
  expect(
    providerPlan("api", ["--base-url", "http://127.0.0.1:3232/api", "--model", "sample"])[1]?.data
      .api_key_file,
  ).toBe("api");
  expect(providerPlan("api", [])[1]?.data.base_url).toBeNull();
});
