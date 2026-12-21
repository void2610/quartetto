import { existsSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(new URL("../qt-muse/package.json", import.meta.url));
const { chromium } = require("playwright-core");

export function launch() {
  const executablePath =
    process.env.CHROMIUM_PATH || (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : null);
  return chromium.launch(executablePath ? { executablePath } : { channel: "chrome" });
}
