import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { root } from "../src/config.js";

function options() {
  const cwd = mkdtempSync(join(tmpdir(), "qt #起動 "));
  return {
    cwd,
    env: { ...process.env, HOME: cwd, QT_CONNECTION_FILE: "設定 ファイル/connection.json" },
    encoding: "utf8" as const,
  };
}

it("チェックアウトの外から空白のある相対パスで connection を使える", () => {
  const opts = options();
  try {
    const cli = join(root, "quartetto");
    execFileSync(cli, ["connection", "init", "https://hub.example", "desk"], opts);
    expect(existsSync(join(opts.cwd, "設定 ファイル/connection.json"))).toBe(true);
    expect(JSON.parse(execFileSync(cli, ["connection", "export"], opts))).toEqual({
      hub_url: "https://hub.example",
    });
  } finally {
    rmSync(opts.cwd, { recursive: true, force: true });
  }
});

it.each([
  ["qt-runner", "--once"],
  ["qt-monitor", "--once"],
])("%s の --help が出る", (bin, want) => {
  const opts = options();
  try {
    expect(execFileSync(join(root, "tools/instance/bin", bin), ["--help"], opts)).toContain(want);
  } finally {
    rmSync(opts.cwd, { recursive: true, force: true });
  }
});

it("guard の --help が出る", () => {
  const opts = options();
  try {
    expect(execFileSync(join(root, "quartetto"), ["guard", "--help"], opts)).toContain("merge_pr");
  } finally {
    rmSync(opts.cwd, { recursive: true, force: true });
  }
});
