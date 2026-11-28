import { exitAfterFlush } from "../../src/cli.js";

process.stdout.write(`${"x".repeat(300_000)}\n`);
exitAfterFlush(process.stdout, (code) => process.exit(code), 0);
