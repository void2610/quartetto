import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storeProfile, writePrivate } from "@quartetto/connection/profile";
import { afterEach, expect, it, vi } from "vitest";
import { paths } from "../src/config.js";
import { diagnose } from "../src/doctor.js";

const secret = "private-value";
const dirs: string[] = [];
function profile() {
  const HOME = mkdtempSync(join(tmpdir(), "qt-doctor-"));
  dirs.push(HOME);
  const env = { HOME, PATH: "/bin:/usr/bin" };
  storeProfile(env, {
    hub_url: "https://hub.example",
    host: "desk",
    token_files: { hub: "keys/hub" },
  });
  writePrivate(join(paths(env).dir, "keys/hub"), secret);
  return env;
}
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
it("オフラインは外部通信なしで設定と鍵を調べる", async () => {
  const env = profile();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const findings = await diagnose(env, true);
  expect(findings.some((f) => f.level === "error")).toBe(false);
  expect(JSON.stringify(findings)).not.toContain(secret);
  expect(fetch).not.toHaveBeenCalled();
});
it("読み取り権限が広い鍵と別の接続先を拒む", async () => {
  const env = profile();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect(
    (await diagnose({ ...env, QT_HUB_URL: "https://other.example" })).some(
      (f) => f.level === "error",
    ),
  ).toBe(true);
  chmodSync(join(paths(env).dir, "keys/hub"), 0o644);
  expect((await diagnose(env)).some((f) => f.level === "error")).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
});
it("認証先のエラー本文や鍵を表示しない", async () => {
  const env = profile();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(secret, { status: 403 })),
  );
  const findings = await diagnose(env);
  expect(findings.some((f) => f.message.includes("connection check hub"))).toBe(true);
  expect(JSON.stringify(findings)).not.toContain(secret);
});
it("Hub のホストと担当は GET だけで調べる", async () => {
  const env = profile();
  const methods: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, options: RequestInit) => {
      methods.push(options.method ?? "GET");
      if (url.endsWith("self"))
        return Response.json({ role: "hub", device: "desk", id: "dev_0123456789abcdef" });
      if (url.includes("/hosts")) return Response.json({ items: [{ id: "desk", enabled: true }] });
      return Response.json({ items: [] });
    }),
  );
  const findings = await diagnose(env);
  expect(methods).toEqual(["GET", "GET", "GET"]);
  expect(findings.some((f) => f.level === "error")).toBe(false);
});
