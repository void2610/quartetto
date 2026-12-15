import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FIXED_CLAUDE, residentStartShell } from "../src/adapters/host-platform.js";

const start = residentStartShell("darwin", {
  label: "io.quartetto.host-lse_0123456789abcdef",
  workdir: "/w",
  stdout: "/o",
  stderr: "/e",
  home: "/Users/user",
  claudeArgs: "remote-control",
});

// 起動の1行から、claude の実行パスを決める部分だけを sh で評価する
function resolveClaude(home: string, path = "/usr/bin:/bin"): string {
  const expr = start.match(/-- ("\$\(.*\)") remote-control$/)?.[1];
  if (!expr) throw new Error(`claude の実行パスの式がありません: ${start}`);
  return execFileSync("/bin/sh", ["-c", `printf %s ${expr}`], {
    env: { HOME: home, PATH: path },
  }).toString();
}

describe("residentStartShell の claude の実行パス", () => {
  it("版の番号を含まない写しがあればそれを使う", () => {
    const home = mkdtempSync(join(tmpdir(), "qt-home-"));
    const fixed = join(home, FIXED_CLAUDE);
    mkdirSync(join(fixed, ".."), { recursive: true });
    writeFileSync(fixed, "#!/bin/sh\n");
    chmodSync(fixed, 0o755);
    expect(resolveClaude(home)).toBe(fixed);
  });

  it("写しが無ければ Homebrew の claude を使う", () => {
    const home = mkdtempSync(join(tmpdir(), "qt-home-"));
    expect(resolveClaude(home)).toBe("/opt/homebrew/bin/claude");
  });

  it("独自のインストール先でも PATH 上の claude を使う", () => {
    const home = mkdtempSync(join(tmpdir(), "qt cli-"));
    const cli = join(home, "claude");
    writeFileSync(cli, "#!/bin/sh\n", { mode: 0o755 });
    expect(resolveClaude(home, home)).toBe(cli);
    expect(start).toContain("command -v qt-gui-run");
    expect(start).toContain('--env "PATH=$PATH:');
  });

  it("Linux は PATH の claude のまま", () => {
    const linux = residentStartShell("linux", {
      label: "l",
      workdir: "/w",
      stdout: "/o",
      stderr: "/e",
      home: "/home/u",
      claudeArgs: "remote-control",
    });
    expect(linux).toContain("exec claude remote-control");
  });
});
