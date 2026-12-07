import { renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

export const ROOT = dirname(fileURLToPath(import.meta.url));
export const OUTFILE = join(ROOT, "dist", "cli.js");

/** src/cli.ts を packages/core ごと1ファイルに束ねる。動いている qt-muse が書きかけを読まないよう、別名に書いてから置き換える */
export async function buildCli(outfile = OUTFILE) {
  const tmp = `${outfile}.${process.pid}.tmp.js`;
  await build({
    entryPoints: [join(ROOT, "src", "cli.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    external: ["playwright-core"],
    outfile: tmp,
    logLevel: "warning",
  });
  renameSync(tmp, outfile);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await buildCli();
