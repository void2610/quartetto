import { setTimeout as sleep } from "node:timers/promises";
import { requireHost } from "@quartetto/connection";
import { connect } from "./connection.js";
import { createRunner } from "./runner.js";
import { localCaps } from "./runtime.js";

const { request, url, host: configured, tokenFile } = connect("runner");
const host = requireHost(configured);
const poll = createRunner(localCaps(request, host, tokenFile), url, host);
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
