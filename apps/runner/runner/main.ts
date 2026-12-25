import { setTimeout as sleep } from "node:timers/promises";
import { requireHost } from "@quartetto/connection";
import { signalReady } from "@quartetto/connection/service";
import { machineMeter } from "../src/machine.js";
import { state } from "../src/state.js";
import { runnerPollDelayMs } from "./cadence.js";
import { connect } from "./connection.js";
import { type RunnerMode, startManagedHeartbeat } from "./heartbeat.js";
import { ensureRunnerKey, managedRunner } from "./managed.js";
import { createRunner } from "./runner.js";
import { localCaps } from "./runtime.js";

const args = process.argv.slice(2);
const managed = args[0] === "--managed";
if (args.length > 1 || (args.length === 1 && !managed && args[0] !== "--once")) {
  console.log("使い方: qt-runner [--once | --managed]");
  process.exit(args.length === 1 && ["--help", "-h"].includes(args[0] ?? "") ? 0 : 1);
}
if (managed) ensureRunnerKey(process.env);
const runner = connect("runner");
const { request, url, host: configured, tokenFile, operations } = runner;
const host = requireHost(configured);
if (!operations)
  throw new Error(
    "Runner には connection.json の operations.repository または QT_REPOSITORY が必要です",
  );
state.operations = operations;
const caps = localCaps(request, host, tokenFile);
const stop = new AbortController();
// 0 以外で終えると launchd の KeepAlive と systemd の Restart=on-failure のどちらでも起こし直される
const RESTART_EXIT_CODE = 75;
const poll = createRunner(
  caps,
  url,
  host,
  managed
    ? () => {
        process.exitCode = RESTART_EXIT_CODE;
        stop.abort();
      }
    : undefined,
);
const reconcile = managed
  ? managedRunner(process.env, runner, !!caps.museControl, machineMeter(caps))
  : null;
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => stop.abort());

if (args[0] === "--once") await poll(stop.signal);
else {
  let connected = false;
  let previous: RunnerMode | undefined;
  function disconnected(error: unknown) {
    if (connected) signalReady(process.env, "runner", false);
    connected = false;
    console.error(String(error));
  }
  const heartbeat = reconcile ? startManagedHeartbeat(reconcile, stop.signal, disconnected) : null;
  try {
    await heartbeat?.started;
    while (!stop.signal.aborted) {
      const beganAt = performance.now();
      let successful = false;
      let empty = false;
      try {
        const mode = heartbeat ? heartbeat.mode() : "enabled";
        if (mode && mode !== previous && mode !== "enabled")
          console.log(
            mode === "pending"
              ? "Console で実行の許可を待っています"
              : "タスクの実行を無効にしています",
          );
        previous = mode;
        // A failed health check still allows observing owned work, not new claims.
        if (!heartbeat || heartbeat.canObserve())
          empty = await poll(stop.signal, heartbeat?.canClaim);
        successful = !heartbeat?.failed();
        if (successful && !connected && !stop.signal.aborted) {
          signalReady(process.env, "runner", true);
          console.log(`Runner (${host}) が Hub に接続しました`);
          connected = true;
        }
      } catch (err) {
        disconnected(err);
      }
      const delay = runnerPollDelayMs(performance.now() - beganAt, previous, successful, empty);
      await sleep(delay, undefined, { signal: stop.signal }).catch((error) => {
        if (!stop.signal.aborted) throw error;
      });
    }
  } finally {
    stop.abort();
    await heartbeat?.done;
  }
  // 裏で動く観測が残ってもプロセスを終え、常駐の仕組みに起こし直させる
  if (process.exitCode === RESTART_EXIT_CODE) process.exit(RESTART_EXIT_CODE);
}
