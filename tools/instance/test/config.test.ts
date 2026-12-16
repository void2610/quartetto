import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readProfile } from "@quartetto/connection";
import { storeProfile } from "@quartetto/connection/profile";
import { afterEach, expect, it } from "vitest";
import { init, paths, readAdmin, readInstance } from "../src/config.js";

const homes: string[] = [];
function home() {
  const HOME = mkdtempSync(join(tmpdir(), "quartetto init-"));
  homes.push(HOME);
  return { HOME };
}
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { force: true, recursive: true });
});
const repo = ["--repo", "example/fork"];
const cloud = [...repo, "--account", "a".repeat(32), "--subdomain", "team"];
const db = "00000000-0000-4000-8000-000000000001";

it("ローカルの管理鍵を分け、再実行で作り直さない", () => {
  const env = home();
  const config = init(env, repo);
  expect(config.hub_url).toBe("http://127.0.0.1:8787");
  expect(readProfile(env)?.operations?.repository).toBe("example/fork");
  const secret = readAdmin(env);
  expect(secret).toMatch(/^[a-f0-9]{64}$/);
  expect(init(env, [])).toEqual(config);
  expect(readAdmin(env)).toBe(secret);
  for (const file of [paths(env).file, paths(env).instance, paths(env).admin])
    expect(statSync(file).mode & 0o777).toBe(0o600);
  for (const file of [paths(env).file, paths(env).instance])
    expect(readFileSync(file, "utf8")).not.toContain(secret);
  expect(() => init(env, [...cloud])).toThrow();
  expect(() => readInstance({ ...env, QT_HUB_URL: "https://wrong.example" })).toThrow();
  expect(readInstance(env)).toEqual(config);
});

it("既存の鍵参照と運用設定を保ち、既存の Hub に管理鍵を発行しない", () => {
  const env = home();
  const profile = {
    hub_url: "https://hub.example",
    host: "laptop",
    operations: { repository: "example/fork", runner_owners: ["example"] },
    token_files: { hub: "keys/hub" },
  };
  storeProfile(env, profile);
  const config = init(env, ["--account", "a".repeat(32), "--database-id", db]);
  expect(config.mode).toBe("existing");
  expect(readProfile(env)).toEqual(profile);
  expect(() => readAdmin(env)).toThrow();
  expect(() => init(env, ["--host", "other"])).toThrow();
  expect(() => init(env, ["--database-id", "00000000-0000-4000-8000-000000000002"])).toThrow();
  expect(() => init(env, ["--repo", "team/mismatch"])).toThrow();
  expect(() => readInstance({ ...env, CLOUDFLARE_ACCOUNT_ID: "b".repeat(32) })).toThrow();
  expect(readInstance(env)).toEqual(config);
});

it("開発用 Hub の移行先でも管理鍵を作らずに Runner の設定を補う", () => {
  const env = home();
  const profile = { hub_url: "http://127.0.0.1:8787", host: "desk" };
  storeProfile(env, profile);
  const config = init(env, [...repo, "--existing"]);
  expect(config.mode).toBe("existing");
  expect(readProfile(env)).toEqual({ ...profile, operations: { repository: "example/fork" } });
  expect(() => readAdmin(env)).toThrow();
  expect(init(env, [])).toEqual(config);
  expect(readInstance(env)).toEqual(config);
});

it("既存 Hub の HTTP 接続は開発用のアドレスとポートだけに許す", () => {
  for (const hub of ["http://127.0.0.1", "http://localhost:8787", "http://example.com:8787"])
    expect(() => init(home(), [...repo, "--existing", "--hub", hub])).toThrow();
  expect(() =>
    init(home(), [
      ...repo,
      "--account",
      "a".repeat(32),
      "--existing",
      "--hub",
      "http://127.0.0.1:8787",
      "--database-id",
      db,
    ]),
  ).toThrow("HTTPS");
});

it("Access を後から関連付け、別アカウントへの切り替えを拒否する", () => {
  const env = home();
  const first = init(env, cloud);
  expect(first.hub_url).toBe("https://quartetto-hub.team.workers.dev");
  const admin = readAdmin(env);
  const cfg = init(env, ["--access-team", "team", "--access-aud", "c".repeat(64)]);
  expect(cfg.cloudflare?.access?.team_domain).toBe("https://team.cloudflareaccess.com");
  expect(readAdmin(env)).toBe(admin);
  expect(() => init(env, ["--account", "b".repeat(32)])).toThrow();
  expect(() => init(env, ["--access-aud", "b".repeat(64)])).toThrow();
  expect(() =>
    init(env, ["--access-team", "https://team.example", "--access-aud", "b".repeat(64)]),
  ).toThrow();
  expect(readInstance(env)).toEqual(cfg);
});

it("初期化の途中だけ管理鍵を発行し直し、完了後は紛失した鍵を作り直さない", () => {
  const env = home();
  const config = init(env, repo);
  const { admin, instance } = paths(env);
  const pending = JSON.stringify({ ...config, initializing: true });
  writeFileSync(instance, pending);
  const original = readAdmin(env);
  expect(() => readInstance(env)).toThrow("途中");
  init(env, repo);
  expect(readAdmin(env)).toBe(original);
  writeFileSync(instance, pending);
  rmSync(admin);
  init(env, repo);
  expect(readAdmin(env)).not.toBe(original);
  expect(readInstance(env)).toEqual(config);
  rmSync(admin);
  init(env, repo);
  expect(() => readAdmin(env)).toThrow("管理鍵");
});

it("壊れた設定や認証情報をエラーに出さない", () => {
  const env = home();
  init(env, repo);
  writeFileSync(paths(env).instance, "private settings");
  expect(() => readInstance(env)).toThrow(/^instance\.json/);
  expect(() => init(env, repo)).not.toThrowError(/private settings/);
});
