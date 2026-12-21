import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  connectionKeyState,
  parseProfile,
  profilePath,
  resolveConnection,
} from "@quartetto/core/pure/connection";
import { afterEach, expect, it, vi } from "vitest";
import { check, enroll } from "../src/devices.js";
import { connection, readProfile } from "../src/files.js";
import { installKey, storeProfile } from "../src/profile.js";
import { readinessFile, readyPid, signalReady } from "../src/service.js";
const homes: string[] = [];
it("招待期限は引き換えるまでだけ有効で、失効は引き換え済みの鍵にも優先する", () => {
  const time = "2026-12-01T00:00:00Z";
  const expires = Date.parse(time);
  const key = { invitation_expires_at: time };
  expect(connectionKeyState(key, expires - 1)).toBe("招待中");
  expect(connectionKeyState(key, expires)).toBe("期限切れ");
  expect(connectionKeyState({ ...key, redeemed_at: time }, expires + 1)).toBe("有効");
  expect(connectionKeyState({ ...key, redeemed_at: time, revoked_at: time }, expires + 1)).toBe(
    "失効",
  );
  expect(connectionKeyState({ ...key, revoked_at: time }, expires - 1)).toBe("失効");
});

function home() {
  const dir = mkdtempSync(join(tmpdir(), "qt-connection-"));
  homes.push(dir);
  return { HOME: dir };
}
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const hub_url = "https://hub.example.org";
const secret = "unit-test-only-no-output";
const run = (env: NodeJS.ProcessEnv, args: string[], input = "") =>
  execFileSync(process.execPath, ["--import", "tsx", "tools/connection/src/cli.ts", ...args], {
    cwd: resolve("../.."),
    env,
    input,
    stdio: "pipe",
    encoding: "utf8",
  });

it("端末の移行では接続先だけを渡し、古いホスト名や鍵のパスを引き継がない", () => {
  const a = home();
  const b = home();
  run(a, ["init", hub_url, "mac-a"]);
  expect(run(a, ["put", "runner"], secret)).not.toContain(secret);
  run(a, ["link", "hub", "/run/secrets/sops"]);
  const file = connection("runner", a).tokenFile ?? "";
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(connection("runner", a).token()).toBe(secret);
  const printed = run(a, ["export"]);
  expect(JSON.parse(printed)).toEqual({ hub_url });
  expect(readFileSync(profilePath(a) ?? "", "utf8")).not.toContain(secret);
  run(b, ["import", "mac-b"], printed);
  expect(readProfile(b)).toEqual({ hub_url, host: "mac-b" });
  expect(() => connection("runner", b).token()).toThrow("QT_RUNNER_TOKEN_FILE");
  expect(() => run(a, ["init", "https://other.test"])).toThrow();
  expect(() => run(a, ["put", "runner"], "other")).toThrow();
  expect(connection("runner", a).token()).toBe(secret);
});

it("鍵を更新すると同じ接続が次のリクエストで読み直す。異なる用途には流用しない", () => {
  const env = home();
  storeProfile(env, { hub_url, host: "mac-a" });
  installKey(env, "relay", secret);
  const config = connection("relay", env);
  expect(config.token()).toBe(secret);
  installKey(env, "relay", "second", "replace");
  expect(config.token()).toBe("second");
  expect(() => connection("runner", env).token()).toThrow("QT_RUNNER_TOKEN_FILE");
  expect(() => connection("runner", { ...env, HUB_TOKEN: secret }).token()).toThrow(
    "QT_RUNNER_TOKEN_FILE",
  );
  expect(() => connection("hub", env).token()).toThrow("QT_HUB_TOKEN_FILE");
});

it("URL とホストの変更で別の鍵を送らず、明示した既存の環境変数を優先する", () => {
  const env = { ...home(), QT_HUB_URL: "https://other.example.org", QT_RELAY_HOST: "mac-b" };
  storeProfile(env, {
    hub_url,
    host: "mac-a",
    token_files: { hub: "keys/hub", relay: "keys/relay" },
  });
  expect(() => connection("relay", env)).toThrow("QT_HUB_URL");
  expect(() => connection("relay", { ...env, QT_HUB_URL: hub_url })).toThrow("QT_RELAY_HOST");
  expect(
    connection("relay", { ...env, QT_RELAY_TOKEN_FILE: "/external" }, (path) =>
      path === "/external" ? "external" : undefined,
    ).token(),
  ).toBe("external");
  expect(connection("hub", { ...env, HUB_TOKEN: "external" }).token()).toBe("external");
  expect(() =>
    connection(
      "hub",
      { ...env, HUB_TOKEN: "external", QT_HUB_TOKEN_FILE: "/missing" },
      () => undefined,
    ).token(),
  ).toThrow("読めません");
});

it("設定や鍵が壊れても平文を診断に含めない", () => {
  const env = home();
  for (const hub_url of [
    "http://example.org",
    `https://user:${secret}@example.org`,
    `https://example.org/?key=${secret}`,
    `https://example.org/${secret}`,
  ])
    expect(() => storeProfile(env, { hub_url })).toThrow(/HTTPS/);
  expect(() => parseProfile(`{"hub_url":"https://hub.example.org","token":"${secret}"}`)).toThrow(
    /token_files/,
  );
  const bad = join(env.HOME, "bad");
  writeFileSync(bad, secret);
  expect(() => readProfile({ ...env, QT_CONNECTION_FILE: bad })).toThrow("JSON");
  const read = () => {
    throw new Error(secret);
  };
  expect(() =>
    connection("hub", { ...env, QT_HUB_URL: hub_url, QT_HUB_TOKEN_FILE: bad }, read).token(),
  ).toThrow(/^QT_HUB_TOKEN_FILE .*を読めませんでした$/);
  expect(() =>
    connection(
      "hub",
      { ...env, QT_HUB_URL: hub_url, QT_HUB_TOKEN_FILE: bad },
      () => `${secret} header`,
    ).token(),
  ).toThrow(/有効なトークン/);
});

it("接続設定と鍵の相対パスは作業ディレクトリに依存しない", () => {
  const env = { ...home(), QT_CONNECTION_FILE: "~/settings/hub.json" };
  const data = { hub_url, token_files: { hub: "~/keys/hub", runner: "keys/runner" } };
  storeProfile(env, data);
  expect(resolveConnection("hub", env, data).tokenFile).toBe(join(env.HOME, "keys/hub"));
  expect(connection("runner", env).tokenFile).toBe(join(env.HOME, "settings/keys/runner"));
  expect(() =>
    parseProfile(JSON.stringify({ ...data, token_files: { hub: "../outside" } })),
  ).toThrow("token_files");
});

it("配信用の招待は権限を絞って保存し、同じ場所への上書きや端末名の誤りを拒む", () => {
  const env = home();
  const dir = join(String(env.HOME), "invitations");
  const prepare = (...targets: string[]) => run(env, ["prepare", hub_url, dir, ...targets]);
  for (const target of ["../hub", "target/unknown", "desk/hub/other", "BAD/runner"])
    expect(() => prepare(target)).toThrow();
  expect(() => prepare("desk/hub", "desk/hub")).toThrow();
  const output = prepare("desk/hub", "desk/runner");
  expect(output).not.toMatch(/qti_|qtd_|dev_/);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  for (const name of ["desk-hub.invite", "desk-runner.invite", "hashes.json"])
    expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
  const hashes = readFileSync(join(dir, "hashes.json"), "utf8");
  expect(hashes).not.toMatch(/qti_|qtd_/);
  expect(JSON.parse(hashes).items).toHaveLength(2);
  expect(() => prepare("desk/relay")).toThrow();
  expect(readFileSync(join(dir, "hashes.json"), "utf8")).toBe(hashes);
});

it("移行では外部ファイルを上書きせず、指定した用途の参照だけを切り替える", () => {
  const env = home();
  const path = join(env.HOME, "shared");
  writeFileSync(path, "legacy");
  storeProfile(env, { hub_url, host: "desk", token_files: { runner: path, relay: path } });
  expect(() => installKey(env, "runner", "device", "replace")).toThrow("外部管理");
  expect(() => installKey(env, "hub", "device", "migrate")).toThrow("外部管理");
  installKey(env, "runner", "device", "migrate");
  expect(readFileSync(path, "utf8")).toBe("legacy");
  expect(connection("runner", env).token()).toBe("device");
  expect(connection("relay", env).token()).toBe("legacy");
  expect(() => installKey(env, "runner", "other", "migrate")).toThrow("外部管理");
  writeFileSync(join(env.HOME, ".config/quartetto/keys/relay"), "other");
  expect(() => installKey(env, "relay", "device", "migrate")).toThrow("設定済み");
  expect(connection("relay", env).token()).toBe("legacy");
});

it("管理端末の登録は招待をファイルに残さず、失敗した鍵を失効させる", async () => {
  const env = home();
  storeProfile(env, { hub_url: "https://hub.example", host: "desk" });
  const item = { role: "runner", device: "desk", id: "dev_0123456789abcdef" };
  const invitation = `qti_${"a".repeat(64)}`;
  const token = `qtd_${"b".repeat(64)}`;
  let fail = true;
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string, opts: RequestInit) => {
    const action = url.split("/").at(-1);
    const value = new Headers(opts.headers).get("Authorization");
    expect(value).toBe(
      `Bearer ${action === "redeem" ? invitation : action === "self" ? token : "admin"}`,
    );
    calls.push(String(action));
    if (action === "invite")
      return Response.json({
        ...item,
        invitation,
        invitation_expires_at: new Date(Date.now() + 60000).toISOString(),
      });
    if (action === "redeem") return Response.json({ ...item, token }, { status: fail ? 400 : 200 });
    if (action === "self") return Response.json({ ...item, runner_host: "desk" });
    return Response.json({});
  });
  await expect(enroll(env, "runner", "admin")).rejects.toThrow();
  expect(calls).toEqual(["invite", "redeem", "revoke"]);
  fail = false;
  await enroll(env, "runner", "admin");
  expect(connection("runner", env).token()).toBe(token);
  await check(env, "runner", true);
  await expect(enroll(env, "runner", "admin")).rejects.toThrow("設定済み");
  expect(calls).toEqual(["invite", "redeem", "revoke", "invite", "redeem", "self"]);
});

it("同じ接続先の常駐ジョブだけが接続状態を更新する", () => {
  const HOME = mkdtempSync(join(tmpdir(), "qt-ready-"));
  homes.push(HOME);
  const env = { HOME, QT_SERVICE_MANAGER: "profile", QT_SERVICE_NAME: "relay" };
  const file = readinessFile(env, "relay");
  signalReady({ HOME }, "relay", true);
  expect(readyPid(file)).toBeNull();
  signalReady(env, "relay", true);
  expect(readyPid(file)).toBe(process.pid);
  signalReady(env, "runner", true);
  expect(readyPid(readinessFile(env, "runner"))).toBeNull();
  signalReady(env, "relay", false);
  expect(readyPid(file)).toBeNull();
});

it("既存の設定は現行の鍵だけを引き継ぐ", () => {
  const profile = parseProfile(
    JSON.stringify({
      hub_url,
      host: "mac-a",
      token_files: { hub: "keys/hub", runner: "keys/runner", request: "keys/request" },
    }),
  );
  expect(profile.token_files).toEqual({ hub: "keys/hub", runner: "keys/runner" });
  expect(() =>
    parseProfile(JSON.stringify({ hub_url, token_files: { invalid: "keys/other" } })),
  ).toThrow();
});
