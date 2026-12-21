import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { requireHost } from "@quartetto/connection";
import { signalReady } from "@quartetto/connection/service";
import { runtimeDirectory } from "@quartetto/core/pure/connection";
import { connect } from "../runner/connection.js";
import { localCaps } from "../runner/runtime.js";
import { state } from "../src/state.js";
import { createMonitor } from "./monitor.js";

async function run(once: boolean) {
  const { url, request, tokenFile, operations, host: configured } = connect("hub");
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
  const caps = localCaps(request, host, tokenFile, "monitor");
  const monitor = createMonitor(caps, url, randomUUID());
  await monitor.claim();
  if (!once) signalReady(process.env, "monitor", true);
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
  try {
    while (!signal.aborted) {
      const started = Date.now();
      try {
        await monitor.tick();
      } catch (error) {
        if (once) throw error;
        console.error("利用量を取得できませんでした。次回の計測で再試行します");
      }
      if (once) break;
      await sleep(Math.max(0, 60000 - (Date.now() - started)));
    }
  } finally {
    stop.abort();
    signalReady(process.env, "monitor", false);
    await heartbeat;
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
