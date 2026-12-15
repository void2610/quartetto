import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { requireHost } from "@quartetto/connection";
import { signalReady } from "@quartetto/connection/service";
import { runtimeDirectory } from "@quartetto/core/pure/connection";
import { connect } from "../runner/connection.js";
import { localCaps } from "../runner/runtime.js";
import type { Caps } from "../src/caps.js";
import { consoleSocketUrl, listen } from "../src/notification-socket.js";
import { state } from "../src/state.js";
import { WAKE_INTERVAL_MS } from "../src/wake.js";
import { createMonitor } from "./monitor.js";

async function run(once: boolean) {
  const { url, request, token, tokenFile, operations, host: configured } = connect("hub");
  const host = requireHost(configured);
  state.operations = operations;
  state.runtimeDir = runtimeDirectory(process.env) ?? undefined;
  const stop = new AbortController();
  const { signal } = stop;
  for (const name of ["SIGINT", "SIGTERM"] as const) process.once(name, () => stop.abort());
  const sleep = async (ms: number) =>
    delay(ms, undefined, { signal }).catch((error) => {
      if (!signal.aborted) throw error;
    });
  const caps: Caps = {
    ...localCaps(request, host, tokenFile, "monitor"),
    hubToken: async () => token(),
    sessionRoot: () => process.cwd(),
    uiLog: () => {},
    uiToast: () => {},
    uiStatus: () => {},
  };
  const monitor = createMonitor(caps, url, randomUUID());
  let checkpoint = await monitor.claim();
  if (!once) signalReady(process.env, "monitor", true);
  let lastScan = 0;
  let lost = false;
  const renew = async () => {
    while (!signal.aborted) {
      await sleep(30000);
      if (signal.aborted) return;
      try {
        await monitor.renew();
      } catch {
        lost = true;
        stop.abort();
      }
    }
  };
  const heartbeat = renew();
  const socket = once
    ? undefined
    : listen(caps, url, { url: consoleSocketUrl(url), receive: monitor.receive, sleep, signal });
  try {
    while (!signal.aborted) {
      const started = Date.now();
      const scan = started - lastScan >= WAKE_INTERVAL_MS || started < lastScan;
      if (scan) lastScan = started;
      // WebSocket が切れていても毎分未読を確認し、長い見回りの途中でも届いた発言を処理する。
      const tasks = await Promise.allSettled([monitor.receive(), monitor.tick(checkpoint, scan)]);
      for (const result of tasks) if (result.status === "rejected") throw result.reason;
      if (once) break;
      await sleep(Math.max(0, 60000 - (Date.now() - started)));
      if (!signal.aborted) checkpoint = await monitor.claim();
    }
  } finally {
    stop.abort();
    signalReady(process.env, "monitor", false);
    await Promise.allSettled([heartbeat, socket]);
    await monitor.release().catch(() => undefined);
  }
  if (lost) throw new Error("監視の担当を更新できませんでした");
}

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== "--once")) {
  console.log("使い方: qt-monitor [--once]");
  process.exitCode = args.length === 1 && ["--help", "-h"].includes(args[0] ?? "") ? 0 : 1;
} else {
  await run(args[0] === "--once").catch((error) => {
    console.error(error instanceof Error ? error.message : "監視処理に失敗しました");
    process.exitCode = 1;
  });
}
