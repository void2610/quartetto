import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readProfile } from "@quartetto/connection";
import { storeProfile, writePrivate } from "@quartetto/connection/profile";
import { afterEach, expect, it, vi } from "vitest";
import { buildDistribution } from "../src/distribution.js";
import { checkRoot, installDevice, installGuiProgram, stopDevice } from "../src/install-device.js";
import { job } from "../src/jobs.js";

const dirs: string[] = [];
const hub = "https://hub.example";
const code = () => "a".repeat(32);
function setup() {
  const HOME = mkdtempSync(join(tmpdir(), "qt-test-"));
  dirs.push(HOME);
  const env = { HOME, QT_CONNECTION_FILE: join(HOME, "config/connection.json") };
  const start = vi.fn(async () => {});
  const chooseRoot = () => "~/作業 フォルダ";
  return { env, hub, start, code, chooseRoot };
}
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const delivery = {
  files: { relay: "relay", runner: "runner", gui: "gui" },
  host: "desk",
  repository: "owner/repo",
  existing: false,
};

it("配布先に開発環境やソースツリーがなくても常駐サービスから起動できる", async () => {
  const { env } = setup();
  await buildDistribution(env.HOME);
  const files = JSON.parse(readFileSync(join(env.HOME, "client.json"), "utf8"));
  installGuiProgram(env.HOME, files.gui);
  const gui = spawnSync(join(env.HOME, "qt-gui-run"), [], {
    env: { HOME: env.HOME, PATH: `${join(process.execPath, "..")}:/usr/bin:/bin` },
    encoding: "utf8",
  });
  expect(gui.status).toBe(2);
  expect(gui.stderr).toContain("使い方: qt-gui-run");
  for (const role of ["relay", "runner"] as const) {
    expect(files[role].length).toBeGreaterThan(1000);
    expect(files[role].includes(process.cwd())).toBe(false);
    for (const platform of ["darwin", "linux"] as const) {
      const { text } = job(env, platform, role, "desk", env.HOME);
      expect(text).toContain(join(env.HOME, `${role}.mjs`));
      expect(text.includes("--managed")).toBe(role === "runner");
      expect(text).not.toContain("--import");
      expect(text).not.toContain(process.cwd());
    }
  }
});

it("参加時の鍵は端末で作り、Hub へはハッシュだけを送る", async () => {
  const options = setup();
  const { env, start } = options;
  const call = vi
    .fn()
    .mockResolvedValueOnce(Response.json(delivery))
    .mockResolvedValueOnce(Response.json({ host: "desk" }));
  vi.stubGlobal("fetch", call);
  await installDevice(options);
  expect(start).toHaveBeenCalledWith(env, "desk", expect.any(String), ["relay", "runner"]);
  const profile = readProfile(env);
  expect(profile?.operations?.repository).toBe("owner/repo");
  const sent = call.mock.calls[1]?.[1].body;
  for (const role of ["relay", "runner"] as const) {
    const file = join(env.HOME, "config/keys", role);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(sent.includes(readFileSync(file, "utf8").trim())).toBe(false);
    expect(JSON.parse(sent)[`${role}_hash`]).toMatch(/^[0-9a-f]{64}$/);
  }
  expect(existsSync(join(env.HOME, "作業 フォルダ"))).toBe(true);
});

it("別の Hub への鍵送信を止め、既存の中継を置き換えない", async () => {
  const options = setup();
  const { env, start } = options;
  storeProfile(env, {
    host: "desk",
    hub_url: hub,
    token_files: { relay: "keys/relay" },
    operations: { repository: "other/repo" },
  });
  writePrivate(join(env.HOME, "config/keys/relay"), "test");
  const call = vi.fn().mockResolvedValueOnce(Response.json({ ...delivery, existing: true }));
  vi.stubGlobal("fetch", call);
  await expect(installDevice({ ...options, hub: "https://other.example" })).rejects.toThrow(
    /接続設定/,
  );
  expect(call).not.toHaveBeenCalled();
  await installDevice({
    ...options,
    code: () => {
      throw new Error("コードは不要");
    },
  });
  expect(start).toHaveBeenCalledWith(env, "desk", expect.any(String), ["runner"]);
  expect(readProfile(env)?.operations?.repository).toBe("other/repo");
});

it("無効な作業場所と登録失敗で鍵を上書きしない", async () => {
  const options = setup();
  expect(() => checkRoot("relative/path")).toThrow();
  const call = vi
    .fn()
    .mockResolvedValueOnce(Response.json(delivery))
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", call);
  await expect(installDevice(options)).rejects.toThrow(/参加コード/);
  expect(options.start).not.toHaveBeenCalled();
  expect(existsSync(options.env.QT_CONNECTION_FILE)).toBe(false);
  expect(existsSync(join(options.env.HOME, "config/keys/relay"))).toBe(false);
});

it("実行中の端末を更新せず、別の接続先から常駐を解除しない", async () => {
  const options = setup();
  storeProfile(options.env, { host: "desk", hub_url: hub, token_files: { relay: "keys/relay" } });
  writePrivate(join(options.env.HOME, "config/keys/relay"), "test");
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValueOnce(Response.json({ ...delivery, existing: true, busy: true })),
  );
  await expect(installDevice(options)).rejects.toThrow(/終了してから/);
  expect(options.start).not.toHaveBeenCalled();
  await expect(stopDevice(options.env, "https://other.example")).rejects.toThrow(/接続先/);
  expect(await stopDevice(options.env, hub)).toEqual([]);
});
