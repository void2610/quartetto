import { setTimeout as sleep } from "node:timers/promises";
import { requireHost } from "@quartetto/connection";
import { signalReady } from "@quartetto/connection/service";
import { state } from "../src/state.js";
import { runnerPollDelayMs } from "./cadence.js";
import { connect } from "./connection.js";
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
const poll = createRunner(caps, url, host);
const reconcile = managed ? managedRunner(process.env, runner, !!caps.museControl) : null;
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => stop.abort());

if (args[0] === "--once") await poll(stop.signal);
else {
  let connected = false;
  let previous: string | undefined;
  while (!stop.signal.aborted) {
    const beganAt = performance.now();
    let successful = false;
    try {
      const mode =
        (await reconcile?.().catch(async (error) => {
          // 検査の送受信が失敗しても、担当済みの Worker は監視する。新しい作業は引き受けない。
          if (!previous || previous === "enabled")
            await poll(stop.signal, false).catch((err) => console.error(String(err)));
          throw error;
        })) ?? "enabled";
      if (mode !== previous && mode !== "enabled")
        console.log(
          mode === "pending"
            ? "Console で実行の許可を待っています"
            : "タスクの実行を無効にしています",
        );
      previous = mode;
      if (mode === "enabled") await poll(stop.signal);
      if (!connected && !stop.signal.aborted) {
        signalReady(process.env, "runner", true);
        console.log(`Runner (${host}) が Hub に接続しました`);
      }
      connected = true;
      successful = true;
    } catch (err) {
      if (connected) signalReady(process.env, "runner", false);
      connected = false;
      console.error(String(err));
    }
    const delay = runnerPollDelayMs(performance.now() - beganAt, previous, successful);
    await sleep(delay, undefined, { signal: stop.signal }).catch((error) => {
      if (!stop.signal.aborted) throw error;
    });
  }
}
