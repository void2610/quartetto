import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const OLD_DIST =
  'export function runCli() { console.log(JSON.stringify({ tasks: [], version: "old" })); }\n';
const BROKEN_SRC = "<<<<<<< HEAD\nexport function runCli(): void {}\n";
const FIXED_SRC =
  'export function runCli(): void { console.log(JSON.stringify({ tasks: [], version: "new" })); }\n';

/** 本物の bin と build.mjs を写した、リポジトリと同じ形の一時的な作業場所を作る */
function fixture(withDist: boolean): { root: string; bin: string; dist: string; src: string } {
  const root = mkdtempSync(join(tmpdir(), "qt-muse-rebuild-"));
  const tool = join(root, "tools", "qt-muse");
  mkdirSync(join(tool, "bin"), { recursive: true });
  mkdirSync(join(tool, "src"), { recursive: true });
  mkdirSync(join(root, "packages", "core", "src"), { recursive: true });
  const real = fileURLToPath(new URL("..", import.meta.url));
  copyFileSync(join(real, "bin", "qt-muse.mjs"), join(tool, "bin", "qt-muse.mjs"));
  copyFileSync(join(real, "build.mjs"), join(tool, "build.mjs"));
  symlinkSync(join(real, "node_modules"), join(tool, "node_modules"), "dir");
  writeFileSync(join(root, "packages", "core", "src", "index.ts"), "export {};\n");
  const src = join(tool, "src", "cli.ts");
  writeFileSync(src, BROKEN_SRC);
  const dist = join(tool, "dist", "cli.js");
  if (withDist) {
    mkdirSync(join(tool, "dist"), { recursive: true });
    writeFileSync(dist, OLD_DIST);
    const built = new Date("2026-01-01T00:00:00Z");
    utimesSync(dist, built, built);
  }
  const older = new Date("2025-12-31T00:00:00Z");
  utimesSync(join(tool, "build.mjs"), older, older);
  utimesSync(join(root, "packages", "core", "src", "index.ts"), older, older);
  const newer = new Date("2026-01-02T00:00:00Z");
  utimesSync(src, newer, newer);
  return { root, bin: join(tool, "bin", "qt-muse.mjs"), dist, src };
}

function run(bin: string, cwd: string) {
  return spawnSync(process.execPath, [bin, "list"], { cwd, encoding: "utf8" });
}

describe("起動時の作り直し", () => {
  it("src に衝突の印があっても前の dist で動き、失敗は標準エラーに1行だけ出る", () => {
    const { root, bin, dist, src } = fixture(true);
    const broken = run(bin, root);
    expect(broken.status).toBe(0);
    expect(JSON.parse(broken.stdout)).toEqual({ tasks: [], version: "old" });
    expect(broken.stderr.trim().split("\n")).toHaveLength(1);
    expect(broken.stderr).toContain("qt-muse: rebuild-failed:");
    expect(broken.stderr).toContain('tools/qt-muse/src/cli.ts:1:0 Unexpected "<<"');
    expect(readFileSync(dist, "utf8")).toBe(OLD_DIST);
    expect(readdirSync(join(root, "tools", "qt-muse", "dist"))).toEqual(["cli.js"]);

    writeFileSync(src, FIXED_SRC);
    const fixed = run(bin, root);
    expect(fixed.status).toBe(0);
    expect(JSON.parse(fixed.stdout)).toEqual({ tasks: [], version: "new" });
    expect(fixed.stderr).toBe("");
    expect(readFileSync(dist, "utf8")).toContain('"new"');
    expect(readdirSync(join(root, "tools", "qt-muse", "dist"))).toEqual(["cli.js"]);
  }, 30_000);

  it("前の dist が無く作り直しに失敗したら、標準出力に JSON の失敗を出す", () => {
    const { root, bin, dist } = fixture(false);
    const broken = run(bin, root);
    expect(broken.status).toBe(1);
    const out = JSON.parse(broken.stdout) as { state: string; error: string };
    expect(out.state).toBe("failed");
    expect(out.error).toContain('tools/qt-muse/src/cli.ts:1:0 Unexpected "<<"');
    expect(broken.stderr.trim().split("\n")).toHaveLength(1);
    expect(broken.stderr).toContain("qt-muse: rebuild-failed:");
    expect(existsSync(dist)).toBe(false);
  }, 30_000);
});
