#!/usr/bin/env node
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { OUTFILE, ROOT, buildCli } from "../build.mjs";

// dist は packages/core の報告の検証も束ねているので、どちらかが dist より新しければ起動の前に作り直す
const SOURCES = [join(ROOT, "src"), join(ROOT, "..", "..", "packages", "core", "src")];

function newestMtime(dir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const mtime = entry.isDirectory() ? newestMtime(path) : statSync(path).mtimeMs;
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

const built = builtMtime();
if (SOURCES.some((dir) => newestMtime(dir) > built)) await buildCli();
const { runCli } = await import(pathToFileURL(OUTFILE).href);
runCli(process.argv.slice(2));
