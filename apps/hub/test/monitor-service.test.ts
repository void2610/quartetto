import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { expect, it, vi } from "vitest";
import { getConsoleMessage, messageActions } from "../src/console-conversation.js";
import { applyMigrations } from "./read-cost.js";

it("常駐監視が Console の通知を会話側に中継し、終了時に監視権を返す", async () => {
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
    const inbox = await mf.getDurableObjectNamespace("CONSOLE_INBOX");
    const messages = inbox.get(inbox.idFromName("conductor"));
    const notify = async () => {
      const response = await messages.fetch("https://console-inbox/notify", { method: "POST" });
      return ((await response.json()) as { woke: number }).woke;
    };
    const session = await mf.dispatchFetch(`${url}/v1/conductor/inbox/socket`, {
      headers: { Authorization: "Bearer hub", Upgrade: "websocket" },
    });
    expect(session.status).toBe(101);
    const socket = session.webSocket;
    if (!socket) throw new Error("会話の通知に接続できません");
    const signals: unknown[] = [];
    socket.accept();
    socket.addEventListener("message", (event) => signals.push(event.data));
    await writeFile(join(home, "hub"), "hub", { mode: 0o600 });
    await writeFile(
      join(home, "profile.json"),
      JSON.stringify({ hub_url: url, host: "mac-a", token_files: { hub: "hub" } }),
      { mode: 0o600 },
    );
    const service = spawn(process.execPath, ["--import", "tsx", "mods/conductor/monitor/main.ts"], {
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
          expect(await db.prepare("SELECT version FROM conductor_monitor").first("version")).toBe(
            1,
          );
          expect(await pid()).toBe(service.pid);
          expect(await notify()).toBe(1);
        },
        { timeout: 10000 },
      );
      const post = messageActions(db, async () => {
        await notify();
      }).postMessage;
      const msg = await post({ action: "note", text: "見積もりをお願いします" });
      await vi.waitFor(
        async () => {
          expect(signals).toContain("notify");
          const row = await getConsoleMessage(db, msg.id);
          expect(row?.picked_at).toBeTruthy();
          expect(row?.delivered_at).toBeNull();
        },
        { timeout: 5000 },
      );
      expect(
        await db
          .prepare("SELECT COUNT(*) AS n FROM conductor_inbox WHERE message_id=?")
          .bind(msg.id)
          .first("n"),
      ).toBe(1);
    } finally {
      socket.close(1000, "終了");
      service.kill("SIGTERM");
      const timeout = setTimeout(() => service.kill("SIGKILL"), 5000);
      await closed;
      clearTimeout(timeout);
    }
    expect(service.exitCode, errors).toBe(0);
    expect(await pid()).toBe(0);
    expect(
      await db.prepare("SELECT owner FROM conductor_owners WHERE role='monitor'").first(),
    ).toBeNull();
  } finally {
    await mf.dispose();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
