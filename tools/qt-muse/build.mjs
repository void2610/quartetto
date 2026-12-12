import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

export const ROOT = dirname(fileURLToPath(import.meta.url));
export const OUTFILE = join(ROOT, "dist", "cli.js");

/** 作り直しの失敗を、標準エラーの1行に収まる形にする (どのファイルの何行目かを含む) */
export function formatBuildError(err) {
  const first = err?.errors?.[0];
  const oneLine = (text) => String(text).replace(/\s+/g, " ").trim();
  if (first?.location) {
    const { file, line, column } = first.location;
    const rest = err.errors.length > 1 ? ` (ほか${err.errors.length - 1}件)` : "";
    return oneLine(`${file}:${line}:${column} ${first.text}${rest}`);
  }
  if (first?.text) return oneLine(first.text);
  return oneLine(err instanceof Error ? err.message : String(err));
}

/** src/cli.ts を packages/core ごと1ファイルに束ねる。一時の出力先に作り、成功したときだけ dist に入れ替える */
export async function buildCli(outfile = OUTFILE) {
  mkdirSync(dirname(outfile), { recursive: true });
  const tmp = `${outfile}.${process.pid}.${randomUUID()}.tmp.js`;
  try {
    await build({
      absWorkingDir: join(ROOT, "..", ".."),
      entryPoints: [join(ROOT, "src", "cli.ts")],
      bundle: true,
      platform: "node",
      format: "esm",
      external: ["playwright-core"],
      outfile: tmp,
      logLevel: "silent",
    });
    renameSync(tmp, outfile);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await buildCli();
  } catch (err) {
    process.stderr.write(`qt-muse: rebuild-failed: ${formatBuildError(err)}\n`);
    process.exitCode = 1;
  }
}
