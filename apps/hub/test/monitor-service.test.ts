import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { expect, it, vi } from "vitest";
import { applyMigrations } from "./read-cost.js";

it("Monitor は対話クライアントなしで計測権を取得し、終了時に返す", async () => {
  const bundle = await build({
    entryPoints: ["src/index.ts"],
    bundle: true,
    external: ["cloudflare:*"],
    format: "esm",
    write: false,
  });
  const mf = new Miniflare({
    modules: true,
    compatibilityDate: "2025-11-01",
    script: bundle.outputFiles[0]?.text ?? "",
    d1Databases: { DB: "monitor" },
    durableObjects: {
      CONSOLE_INBOX: { className: "ConsoleInbox", useSQLite: true },
    },
    bindings: { HUB_TOKEN: "hub" },
  });
  const home = await mkdtemp(join(tmpdir(), "qt-monitor-"));
  try {
    const db = await mf.getD1Database("DB");
    await applyMigrations(db);
    const url = (await mf.ready).origin;
    await writeFile(join(home, "hub"), "hub", { mode: 0o600 });
    await writeFile(
      join(home, "profile.json"),
      JSON.stringify({ hub_url: url, host: "mac-a", token_files: { hub: "hub" } }),
      { mode: 0o600 },
    );
    const service = spawn(process.execPath, ["--import", "tsx", "apps/runner/monitor/main.ts"], {
      cwd: resolve("../.."),
      env: {
        HOME: home,
        PATH: join(home, "isolated"),
        QT_REPOSITORY: "sample-team/quartetto",
        QT_CONNECTION_FILE: join(home, "profile.json"),
        QT_SERVICE_MANAGER: "profile",
        QT_SERVICE_NAME: "monitor",
      },
    });
    let errors = "";
    service.stderr.on("data", (data) => {
      errors += data;
    });
    service.stdin.end();
    const closed = once(service, "close");
    const runtime = join(home, "runtime");
    const pid = async () => {
      const file = (await readdir(runtime)).find((name) => name.endsWith(".monitor.pid"));
      if (!file) throw new Error("監視の起動記録がありません");
      return Number(await readFile(join(runtime, file), "utf8"));
    };
    try {
      await vi.waitFor(
        async () => {
          expect(service.exitCode, errors).toBeNull();
          expect(
            await db
              .prepare("SELECT owner FROM usage_monitor WHERE expires_at>unixepoch()")
              .first("owner"),
          ).toBeTruthy();
          expect(await pid()).toBe(service.pid);
        },
        { timeout: 10000 },
      );
    } finally {
      service.kill("SIGTERM");
      const timeout = setTimeout(() => service.kill("SIGKILL"), 5000);
      await closed;
      clearTimeout(timeout);
    }
    expect(service.exitCode, errors).toBe(0);
    expect(await pid()).toBe(0);
    expect(await db.prepare("SELECT owner FROM usage_monitor").first()).toBeNull();
  } finally {
    await mf.dispose();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
