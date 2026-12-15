import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { connect } from "../runner/connection.js";
import { readSessionSettings, sessionConnection } from "../src/hub-url.js";

async function readSessionConnection(caps: Parameters<typeof readSessionSettings>[0]) {
  return sessionConnection(await readSessionSettings(caps));
}

const hub = "https://hub.example.org";
const profile = {
  hub_url: hub,
  host: "mac-a",
  token_files: { hub: "keys/hub", runner: "keys/runner", request: "keys/request" },
};

it("Conductor が共通設定を読み、クラウドのセッションは明示された Hub を使う", async () => {
  const vars: Record<string, string> = { HOME: "/home/test" };
  let present = true;
  const caps = {
    processRun: async (argv: readonly string[]) => {
      const value = vars[argv[1] ?? ""];
      return {
        exitCode: value ? 0 : 1,
        stdout: value ?? "",
        stderr: "",
        isStdoutTruncated: false,
        isStderrTruncated: false,
      };
    },
    fsExists: async () => present,
    fsRead: async (path: string) => {
      expect(path).toBe("/home/test/.config/quartetto/connection.json");
      if (!present) throw new Error("private text");
      return JSON.stringify(profile);
    },
  };
  expect(await readSessionConnection(caps)).toEqual({
    hubUrl: hub,
    tokenFile: "/home/test/.config/quartetto/keys/hub",
    host: "mac-a",
  });
  vars.QT_HUB_TOKEN_FILE = "/run/secrets/token";
  expect((await readSessionConnection(caps)).tokenFile).toBe(vars.QT_HUB_TOKEN_FILE);
  present = false;
  vars.QT_HUB_TOKEN_FILE = "";
  await expect(readSessionConnection(caps)).rejects.toThrow("QT_HUB_URL");
  vars.QT_HUB_URL = "https://cloud.example";
  expect(await readSessionConnection(caps)).toMatchObject({
    hubUrl: "https://cloud.example",
    tokenFile: null,
  });
  vars.QT_CONNECTION_FILE = "/home/test/.config/quartetto/connection.json";
  await expect(readSessionConnection(caps)).rejects.toThrow(/^接続設定を読み取れません$/);
});

it("Runner と依頼用 CLI で鍵を分け、実行中の接続でも差し替えを読み直す", async () => {
  const home = mkdtempSync(join(tmpdir(), "qt-conn-"));
  const dir = join(home, ".config/quartetto");
  const seen: string[] = [];
  vi.stubGlobal("fetch", async (url: string, opts: RequestInit) => {
    expect(url).toBe(`${hub}/v1/health`);
    const auth = new Headers(opts.headers).get("Authorization");
    seen.push(auth ?? "");
    return new Response("{}");
  });
  try {
    mkdirSync(join(dir, "keys"), { recursive: true });
    writeFileSync(join(dir, "connection.json"), JSON.stringify(profile));
    writeFileSync(join(dir, "keys/request"), "request");
    writeFileSync(join(dir, "keys/runner"), "first");
    const runner = connect("runner", { HOME: home });
    const dot = connect("request", { HOME: home });
    const opts = { method: "GET", headers: {} };
    await dot.request(`${hub}/v1/health`, opts);
    await runner.request(`${hub}/v1/health`, opts);
    writeFileSync(join(dir, "keys/runner"), "changed");
    await runner.request(`${hub}/v1/health`, opts);
    await expect(runner.request("https://elsewhere.example.org/", opts)).rejects.toThrow(
      /Hub 以外/,
    );
    expect(seen).toEqual(["Bearer request", "Bearer first", "Bearer changed"]);
  } finally {
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
  }
});
