import { setTimeout as sleep } from "node:timers/promises";
import { requireHost } from "@quartetto/connection";
import { signalReady } from "@quartetto/connection/service";
import { state } from "../src/state.js";
import { connect } from "./connection.js";
import { createRunner } from "./runner.js";
import { localCaps } from "./runtime.js";

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== "--once")) {
  console.log("使い方: qt-runner [--once]");
  process.exit(args.length === 1 && ["--help", "-h"].includes(args[0] ?? "") ? 0 : 1);
}
const { request, url, host: configured, tokenFile, operations } = connect("runner");
const host = requireHost(configured);
if (!operations)
  throw new Error(
    "Runner には connection.json の operations.repository または QT_REPOSITORY が必要です",
  );
state.operations = operations;
const poll = createRunner(localCaps(request, host, tokenFile), url, host);
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => stop.abort());

if (args[0] === "--once") await poll(stop.signal);
else {
  let connected = false;
  while (!stop.signal.aborted) {
    try {
      await poll(stop.signal);
      if (!connected && !stop.signal.aborted) {
        signalReady(process.env, "runner", true);
        console.log(`Runner (${host}) が Hub に接続しました`);
      }
      connected = true;
    } catch (err) {
      if (connected) signalReady(process.env, "runner", false);
      connected = false;
      console.error(String(err));
    }
    await sleep(15000, undefined, { signal: stop.signal }).catch((error) => {
      if (!stop.signal.aborted) throw error;
    });
  }
}
