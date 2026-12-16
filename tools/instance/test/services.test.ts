import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireProfile, storeProfile, writePrivate } from "@quartetto/connection/profile";
import { afterEach, expect, it, vi } from "vitest";
import { conductorCommand } from "../src/conductor.js";
import { paths } from "../src/config.js";
import { assignedHere, configured, selected } from "../src/services.js";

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
  expect(() => selected(["other"])).toThrow("conductor");
  expect(
    assignedHere([{ enabled: false, kind: "conductor", config: { relay_host: "desk" } }], "desk"),
  ).toBe(false);
});
it("他のホストに割り当てた Conductor は起動しない", async () => {
  const { env, profile } = sample();
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const role = new Headers(init.headers).get("Authorization")?.slice(7);
    if (url.includes("/agents"))
      return Response.json({
        items: [
          { id: "conductor", kind: "conductor", enabled: true, config: { relay_host: "other" } },
        ],
      });
    return Response.json({ role, device: "desk", id: "dev_0123456789abcdef" });
  });
  vi.stubGlobal("fetch", fetch);
  expect(await configured(env, profile, [])).toEqual(["relay", "runner"]);
  await expect(configured(env, profile, ["conductor"])).rejects.toThrow("割り当て");
  expect(await configured(env, profile, ["runner"])).toEqual(["runner"]);
  expect(await configured(env, profile, ["relay"])).toEqual(["relay"]);
  await expect(configured(env, { ...profile, token_files: {} }, ["runner"])).rejects.toThrow(
    "端末鍵",
  );
  expect(() => conductorCommand(env, false)).toThrow("origin");
});

it("見回りだけを起動でき、既定では Conductor と同じ場所で実行する", async () => {
  const { env, profile } = sample();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const role = new Headers(init.headers).get("Authorization")?.slice(7);
    if (url.includes("/agents"))
      return Response.json({
        items: [
          { id: "conductor", kind: "conductor", enabled: true, config: { relay_host: "desk" } },
        ],
      });
    return Response.json({ role, device: "desk", id: "dev_0123456789abcdef" });
  });
  expect(await configured(env, profile, ["monitor"])).toEqual(["monitor"]);
  expect(await configured(env, profile, [])).toEqual(["relay", "runner", "monitor", "conductor"]);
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
