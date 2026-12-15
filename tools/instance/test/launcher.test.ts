import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { root } from "../src/config.js";

it("チェックアウトの外から空白のある相対パスと端末 CLI を使える", () => {
  const cwd = mkdtempSync(join(tmpdir(), "qt #起動 "));
  const options = {
    cwd,
    env: { ...process.env, HOME: cwd, QT_CONNECTION_FILE: "設定 ファイル/connection.json" },
    encoding: "utf8" as const,
  };
  try {
    const cli = join(root, "quartetto");
    execFileSync(cli, ["connection", "init", "https://hub.example", "desk"], options);
    expect(existsSync(join(cwd, "設定 ファイル/connection.json"))).toBe(true);
    expect(JSON.parse(execFileSync(cli, ["connection", "export"], options))).toEqual({
      hub_url: "https://hub.example",
    });
    expect(execFileSync(join(root, "tools/instance/bin/qt-runner"), ["--help"], options)).toContain(
      "--once",
    );
    expect(
      execFileSync(join(root, "tools/instance/bin/qt-monitor"), ["--help"], options),
    ).toContain("--once");
    expect(execFileSync(cli, ["guard", "--help"], options)).toContain("merge_pr");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
