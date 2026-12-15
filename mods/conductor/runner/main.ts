import { setTimeout as sleep } from "node:timers/promises";
import { connect, required } from "./connection.js";
import { createRunner } from "./runner.js";
import { localCaps } from "./runtime.js";

const { request, url } = await connect("QT_RUNNER_TOKEN_FILE");
const host = required("QT_RELAY_HOST");
const poll = createRunner(localCaps(request, host), url, host);
if (process.argv.includes("--once")) await poll();
else
  for (;;) {
    try {
      await poll();
    } catch (err) {
      console.error(String(err));
    }
    await sleep(15000);
  }
