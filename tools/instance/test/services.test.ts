import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireProfile, storeProfile, writePrivate } from "@quartetto/connection/profile";
import { afterEach, expect, it, vi } from "vitest";
import { paths } from "../src/config.js";
import { configured, selected } from "../src/services.js";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sample() {
  const env = { HOME: mkdtempSync(join(tmpdir(), "qt-initial-")) };
  dirs.push(env.HOME);
  storeProfile(env, {
    hub_url: "https://hub.example",
    host: "desk",
    operations: { repository: "a-nonmatching-test/repo" },
    token_files: { hub: "keys/hub", relay: "keys/relay" },
  });
  for (const role of ["relay", "hub"]) writePrivate(join(paths(env).dir, "keys", role), role);
  return { env, profile: requireProfile(env) };
}

it("指定したサービスは重複を除き、不明な名前を拒む", () => {
  expect(selected(["runner", "runner", "relay"])).toEqual(["runner", "relay"]);

  expect(() => selected(["other"])).toThrow("relay / runner / monitor");
});

it("監視と実行を独立して起動でき、他の担当や対話の設定を参照しない", async () => {
  const { env, profile } = sample();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(url).not.toContain("/agents");
    const role = new Headers(init.headers).get("Authorization")?.slice(7);
    return Response.json({ role, device: "desk", id: "dev_0123456789abcdef" });
  });
  expect(await configured(env, profile, ["monitor"])).toEqual(["monitor"]);
  expect(await configured(env, profile, [])).toEqual(["relay", "runner", "monitor"]);
  const runnerOnly = { ...profile, token_files: { relay: "keys/relay" } };
  expect(await configured(env, runnerOnly, [])).toEqual(["relay", "runner"]);
  await expect(configured(env, runnerOnly, ["monitor"])).rejects.toThrow("hub の端末鍵");
});

it("別の鍵やホストが環境にあれば Hub に送らない", async () => {
  const { env, profile } = sample();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await expect(configured({ ...env, QT_HUB_TOKEN: "external" }, profile, [])).rejects.toThrow(
    "環境変数",
  );
  await expect(configured({ ...env, QT_RELAY_HOST: "other" }, profile, [])).rejects.toThrow(
    "ホスト",
  );
  expect(fetch).not.toHaveBeenCalled();
});

it("Runner は管理するリポジトリのない端末で依頼を受け取らない", async () => {
  const { env, profile } = sample();
  await expect(configured(env, { ...profile, operations: undefined }, ["runner"])).rejects.toThrow(
    "--repo",
  );
});
