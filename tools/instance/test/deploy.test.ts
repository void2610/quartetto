import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { init, readAdmin, readInstance, saveInstance } from "../src/config.js";
import {
  checkVacant,
  deploy,
  deployTargets,
  provisionDatabase,
  recordDeployment,
  uploadHub,
} from "../src/deploy.js";
import * as wrangler from "../src/wrangler.js";
import type { Command } from "../src/wrangler.js";

const homes: string[] = [];
function fresh() {
  const env = { HOME: mkdtempSync(join(tmpdir(), "qt deploy-")) };
  homes.push(env.HOME);
  const config = init(env, [
    "--repo",
    "org/app",
    "--subdomain",
    "cloud",
    "--account",
    "a".repeat(32),
  ]);
  return { env, config };
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of homes.splice(0)) rmSync(dir, { force: true, recursive: true });
});
const response = (stdout = "", code = 0, stderr = "") => ({ stdout, code, stderr });
const db = { name: "quartetto", uuid: "00000000-0000-4000-8000-000000000002" };

it("別の環境へ配信しても標準の版を上書きしない", () => {
  const { env } = fresh();
  const other = { ...env, QT_CONNECTION_FILE: join(env.HOME, "test/connection.json") };
  recordDeployment(env, "console", "first");
  recordDeployment(other, "hub", "second");
  recordDeployment(other, "console", "third");
  const read = (p: string) => JSON.parse(readFileSync(join(env.HOME, p, "deployed.json"), "utf8"));
  expect(read(".local/share/quartetto")).toEqual({ console: "first" });
  expect(read("test/runtime")).toEqual({ hub: "second", console: "third" });
});

it("同名のリソースと認証エラーを初回配信と取り違えない", async () => {
  await expect(checkVacant(async () => response("[]"), "hub")).rejects.toThrow("同名");
  await expect(checkVacant(async () => response("", 1, "code: 10000"), "hub")).rejects.toThrow(
    "権限",
  );
  await checkVacant(async () => response("", 1, "[code: 10007]"), "hub");
  const same = vi.fn(async () => response(JSON.stringify([db])));
  await expect(provisionDatabase(same, db.name)).rejects.toThrow("同じ名前");
  expect(same).toHaveBeenCalledTimes(1);
});

it("D1 の作成時にはリポジトリの Wrangler 設定を書き換えない", async () => {
  const run = vi
    .fn<Command>()
    .mockResolvedValueOnce(response("[]"))
    .mockResolvedValueOnce(response())
    .mockResolvedValueOnce(response(JSON.stringify([db])));
  expect(await provisionDatabase(run, db.name)).toBe(db.uuid);
  expect(run.mock.calls[1]?.[0]).toEqual(["d1", "create", db.name, "--update-config=false"]);
});

it("初回の鍵を一時ファイルでのみ渡し、失敗しても残さない", async () => {
  const { env, config } = fresh();
  const key = readAdmin(env);
  let temp = "";
  const run: Command = async (args) => {
    expect(args.join(" ")).not.toContain(key);
    if (args[0] === "deploy") {
      temp = args[2] ?? "";
      expect(statSync(temp).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(temp, "utf8"))).toEqual({
        HUB_TOKEN: key,
        START_RUNNER_HOST: config.host,
      });
      return response("https://other-hub.cloud.workers.dev");
    }
    return response();
  };
  await expect(uploadHub(run, env, config, true)).rejects.toThrow("URL");
  expect(temp).not.toBe("");
  expect(existsSync(temp)).toBe(false);
});

it("再配信時は管理鍵を読み込まず、Access の設定を足しても配信履歴を保つ", async () => {
  const { env, config } = fresh();
  if (!config.cloudflare) throw new Error("配信先が必要です");
  expect(deployTargets(config)).toEqual(["hub"]);
  expect(() => deployTargets(config, "console")).toThrow("Hub");
  config.cloudflare.database_id = db.uuid;
  config.cloudflare.deployed = ["hub"];
  saveInstance(env, config, true);
  init(env, ["--access-team", "test", "--access-aud", "d".repeat(64)]);
  const next = readInstance(env);
  expect(next.cloudflare?.deployed).toEqual(["hub"]);
  expect(deployTargets(next)).toEqual(["hub", "console"]);
  const run = vi.fn<Command>().mockResolvedValue(response());
  await uploadHub(run, { ...env, QT_ADMIN_TOKEN_FILE: "/not-here" }, next, false);
  expect(run.mock.calls.map(([args]) => args)).toEqual([
    ["d1", "migrations", "apply", "DB", "--remote", "--force"],
    ["deploy", "--keep-vars"],
  ]);
});

it("Hub の配信前でも Console のみのドライランでバインディングを検証できる", () => {
  const { env } = fresh();
  const config = init(env, ["--access-team", "team", "--access-aud", "d".repeat(64)]);
  expect(deployTargets(config, "console", true)).toEqual(["console"]);
  expect(() => deployTargets(config, "console")).toThrow("Hub");
  expect(readInstance(env).cloudflare?.deployed).toBeUndefined();
});

it("Console のビルドが失敗したら配信前に止まり、成功時だけ Wrangler へ進む", async () => {
  const { env, config } = fresh();
  if (!config.cloudflare) throw new Error("配信先が必要です");
  config.cloudflare.database_id = db.uuid;
  config.cloudflare.deployed = ["hub"];
  saveInstance(env, config, true);
  init(env, ["--access-team", "team", "--access-aud", "d".repeat(64)]);
  const build = vi
    .fn<Command>()
    .mockRejectedValueOnce(new Error("build error"))
    .mockResolvedValue(response());
  const command = vi.spyOn(wrangler, "command").mockReturnValue(build);
  const run = vi.fn<Command>().mockResolvedValue(response());
  vi.spyOn(wrangler, "withWorker").mockImplementation((_env, _cfg, _target, action) => action(run));
  const args = ["console", "--dry-run"];
  await expect(deploy(env, args)).rejects.toThrow("build error");
  expect(run).not.toHaveBeenCalled();
  await deploy({ ...env, CLOUDFLARE_API_TOKEN: "secret" }, args);
  expect(command).toHaveBeenLastCalledWith(
    wrangler.appDir("console"),
    expect.objectContaining({ CLOUDFLARE_API_TOKEN: undefined }),
    "vite",
  );
  expect(build).toHaveBeenCalledWith(["build"]);
  expect(run).toHaveBeenCalledWith(["deploy", "--dry-run"]);
  expect(build.mock.invocationCallOrder[1]).toBeLessThan(run.mock.invocationCallOrder[0] ?? 0);
});
