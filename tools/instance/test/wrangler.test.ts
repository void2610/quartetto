import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { Instance } from "../src/config.js";
import { temporary, workerConfig } from "../src/wrangler.js";
const cloud = {
  account_id: "a".repeat(32),
  database_id: "00000000-0000-4000-8000-000000000001",
  access: { team_domain: "https://team.cloudflareaccess.com", aud: "c".repeat(64) },
};
const config: Instance = {
  mode: "existing",
  name: "team",
  host: "laptop",
  hub_url: "https://hub.example",
  repo_root: "/work",
  cloudflare: cloud,
};
it("Worker とサービスバインディングは同じインスタンスを指す", () => {
  const hub = workerConfig(config, "hub");
  const consoleConfig = workerConfig(config, "console");
  expect(hub).toContain('name = "team-hub"');
  expect(hub).toContain('database_name = "team"');
  expect(hub).toContain(cloud.database_id);
  expect(hub).not.toContain(cloud.access.aud);
  expect(consoleConfig).toContain('service = "team-hub"');
  expect(consoleConfig).toContain(cloud.access.aud);
  expect(consoleConfig).not.toContain("remote = true");
  expect(consoleConfig).not.toContain(cloud.database_id);
  for (const file of [hub, consoleConfig]) expect(file).toContain(cloud.account_id);
});
it("配信に必要な値を代用しない", () => {
  const fresh = { ...config, cloudflare: { account_id: cloud.account_id } };
  expect(() => workerConfig(fresh, "hub")).toThrow("D1");
  expect(() => workerConfig(fresh, "console")).toThrow("Access");
  expect(() => workerConfig({ ...config, cloudflare: undefined }, "hub")).toThrow("Cloudflare");
  expect(workerConfig(fresh, "console", { preview: true })).toContain("remote = true");
  expect(workerConfig(fresh, "hub", { dry: true })).not.toContain(cloud.database_id);
});
it("失敗しても一時ファイルを消し、先にあるファイルは触らない", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qt wrangler-"));
  const file = join(dir, "file");
  try {
    await expect(
      temporary(file, "config", async (path) => {
        expect(readFileSync(path, "utf8")).toBe("config");
        await expect(temporary(path, "other", async () => {})).rejects.toThrow("既存");
        expect(readFileSync(path, "utf8")).toBe("config");
        throw new Error("検証エラー");
      }),
    ).rejects.toThrow("検証エラー");
    expect(existsSync(file)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
