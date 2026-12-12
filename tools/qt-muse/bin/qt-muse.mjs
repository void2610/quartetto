#!/usr/bin/env node
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { OUTFILE, ROOT, buildCli, formatBuildError } from "../build.mjs";

// dist は packages/core の報告の検証も束ねているので、どちらかが dist より新しければ起動の前に作り直す
const SOURCES = [join(ROOT, "src"), join(ROOT, "..", "..", "packages", "core", "src")];

function newestMtime(path) {
  const stat = statSync(path);
  if (!stat.isDirectory()) return stat.mtimeMs;
  let newest = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const mtime = newestMtime(join(path, entry.name));
    if (mtime > newest) newest = mtime;
  }
  return newest;
}

function builtMtime() {
  try {
    return statSync(OUTFILE).mtimeMs;
  } catch {
    return 0;
  }
}

async function main() {
  // 作り直しに失敗しても前の dist で動く。失敗は標準エラーに1行だけ出し、標準出力の JSON を壊さない
  let rebuildError = null;
  try {
    const built = builtMtime();
    const stale =
      newestMtime(join(ROOT, "build.mjs")) > built ||
      SOURCES.some((dir) => newestMtime(dir) > built);
    if (stale) await buildCli();
  } catch (err) {
    rebuildError = formatBuildError(err);
  }

  if (rebuildError !== null && !existsSync(OUTFILE)) {
    process.stderr.write(`qt-muse: rebuild-failed: ${rebuildError}\n`);
    process.stdout.write(
      `${JSON.stringify({ state: "failed", error: `qt-muse の作り直しに失敗しました: ${rebuildError}` })}\n`,
    );
    process.exitCode = 1;
    return;
  }
  if (rebuildError !== null) {
    process.stderr.write(
      `qt-muse: rebuild-failed: 作り直しに失敗したため前の dist で動きます: ${rebuildError}\n`,
    );
  }

  try {
    const { runCli } = await import(pathToFileURL(OUTFILE).href);
    runCli(process.argv.slice(2));
  } catch (err) {
    const detail = formatBuildError(err);
    process.stderr.write(`qt-muse: dist を読み込めませんでした: ${detail}\n`);
    process.stdout.write(
      `${JSON.stringify({ state: "failed", error: `qt-muse の dist を読み込めませんでした: ${detail}` })}\n`,
    );
    process.exitCode = 1;
  }
}

await main();
