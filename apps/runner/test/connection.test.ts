import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { connect } from "../runner/connection.js";

const hub = "https://hub.example.org";
const profile = {
  hub_url: hub,
  host: "mac-a",
  token_files: { hub: "keys/hub", runner: "keys/runner" },
};

it("Runner と Hub で鍵を分け、実行中の接続でも差し替えを読み直す", async () => {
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
    writeFileSync(join(dir, "keys/hub"), "admin");
    writeFileSync(join(dir, "keys/runner"), "first");
    const runner = connect("runner", { HOME: home });
    const admin = connect("hub", { HOME: home });
    const opts = { method: "GET", headers: {} };
    await admin.request(`${hub}/v1/health`, opts);
    await runner.request(`${hub}/v1/health`, opts);
    writeFileSync(join(dir, "keys/runner"), "changed");
    await runner.request(`${hub}/v1/health`, opts);
    await expect(runner.request("https://elsewhere.example.org/", opts)).rejects.toThrow(
      /Hub 以外/,
    );
    expect(seen).toEqual(["Bearer admin", "Bearer first", "Bearer changed"]);
  } finally {
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
  }
});
