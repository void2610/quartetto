import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/cli.js";
import {
  type GuiRunDeps,
  GuiRunError,
  buildPlist,
  defaultLabel,
  runGuiCommand,
  wrappedArguments,
} from "../src/run.js";

/** ファイルと launchctl を記録する偽 deps。exitAfterPolls 回目の確認で終了ファイルが現れる */
function fakeDeps(opts: { exitAfterPolls?: number; exitCode?: number } = {}): {
  deps: GuiRunDeps;
  files: Map<string, string>;
  execs: string[][];
} {
  const files = new Map<string, string>();
  const execs: string[][] = [];
  let polls = 0;
  const exitAfterPolls = opts.exitAfterPolls ?? 1;
  const deps: GuiRunDeps = {
    home: "/Users/test",
    uid: async () => 501,
    randomSuffix: () => "abc123",
    sleep: async () => {},
    mkdirp: async () => {},
    writeFile: async (path, content) => {
      files.set(path, content);
    },
    readFile: async (path) => {
      const content = files.get(path);
      if (content === undefined) throw new Error(`no such file: ${path}`);
      return content;
    },
    exists: async (path) => {
      if (path.endsWith("/exit")) {
        polls++;
        if (polls >= exitAfterPolls) {
          files.set(path, `${opts.exitCode ?? 0}\n`);
          return true;
        }
        return false;
      }
      return files.has(path);
    },
    remove: async (path) => {
      files.delete(path);
    },
    exec: async (argv) => {
      execs.push([...argv]);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  return { deps, files, execs };
}

const PLIST_PATH = "/Users/test/.local/share/qt-gui-run/io.quartetto.test/job.plist";
const AGENT_PLIST_PATH = "/Users/test/Library/LaunchAgents/io.quartetto.test.plist";

describe("qt-gui-run (FIX-27)", () => {
  it("常駐ジョブだけは異常終了したときに再起動できる", () => {
    const plist = buildPlist({
      label: "io.quartetto.test",
      programArguments: ["/bin/test"],
      stdoutPath: "/tmp/out",
      stderrPath: "/tmp/err",
      runAtLoad: true,
      restartOnFailure: true,
    });
    expect(plist).toContain("<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>");
  });

  it("plist の生成: ラベル・引数・終了コードのラッパー・出力先が入る", () => {
    const plist = buildPlist({
      label: "io.quartetto.test",
      programArguments: wrappedArguments(["/usr/bin/xcodebuild", "-version"], "/tmp/exit"),
      stdoutPath: "/tmp/out.log",
      stderrPath: "/tmp/err.log",
      workdir: "/Users/test/work",
      env: { PATH: "/usr/bin:/bin" },
      runAtLoad: true,
    });
    expect(plist).toContain("<key>Label</key><string>io.quartetto.test</string>");
    expect(plist).toContain("<string>/bin/sh</string>");
    expect(plist).toContain('"$@"');
    expect(plist).toContain("/tmp/exit");
    expect(plist).toContain("<string>/usr/bin/xcodebuild</string>");
    expect(plist).toContain("<string>-version</string>");
    expect(plist).toContain("<key>WorkingDirectory</key><string>/Users/test/work</string>");
    expect(plist).toContain("<key>PATH</key><string>/usr/bin:/bin</string>");
    expect(plist).toContain("<key>StandardOutPath</key><string>/tmp/out.log</string>");
    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    expect(plist).not.toContain("KeepAlive");
    expect(defaultLabel(["/usr/bin/xcodebuild", "-version"], "abc123")).toBe(
      "io.quartetto.gui-run-xcodebuild-abc123",
    );
  });

  it("one-shot: bootstrap して終わるまで待ち、終了コードを返し、bootout と plist 削除で後片付けする", async () => {
    const { deps, files, execs } = fakeDeps({ exitAfterPolls: 3, exitCode: 7 });
    const result = await runGuiCommand(deps, {
      command: ["/bin/echo", "hi"],
      label: "io.quartetto.test",
    });
    expect(result.exitCode).toBe(7);
    expect(result.stdoutPath).toBe("/Users/test/.local/share/qt-gui-run/io.quartetto.test/out.log");
    const boot = execs.find((a) => a[1] === "bootstrap");
    expect(boot).toEqual(["/bin/launchctl", "bootstrap", "gui/501", PLIST_PATH]);
    const bootout = execs.find((a) => a[1] === "bootout");
    expect(bootout).toEqual(["/bin/launchctl", "bootout", "gui/501/io.quartetto.test"]);
    // plist は消え、結果のファイル (exit) は残る
    expect(files.has(PLIST_PATH)).toBe(false);
    expect(files.get(result.exitPath)).toBe("7\n");
  });

  it("one-shot: plist を LaunchAgents に置かず、待つ側が落ちて残ってもログインで走り直さない", async () => {
    const { deps, execs } = fakeDeps();
    await runGuiCommand(deps, { command: ["/bin/echo"], label: "io.quartetto.test" });
    const boot = execs.find((a) => a[1] === "bootstrap");
    expect(boot?.[3]).not.toContain("/Library/LaunchAgents/");
  });

  it("二重起動の防止: 同じラベルの plist が残っていたら起動しない", async () => {
    const { deps, files, execs } = fakeDeps();
    files.set(PLIST_PATH, "既存");
    const err = await runGuiCommand(deps, {
      command: ["/bin/echo"],
      label: "io.quartetto.test",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GuiRunError);
    expect((err as GuiRunError).code).toBe("already_running");
    expect(execs.some((a) => a[1] === "bootstrap")).toBe(false);
  });

  it("keep: 登録と kickstart だけで、待ちも後片付けもしない", async () => {
    const { deps, files, execs } = fakeDeps();
    const result = await runGuiCommand(deps, {
      command: ["/opt/homebrew/bin/claude", "remote-control"],
      label: "io.quartetto.test",
      keep: true,
    });
    expect(result.exitCode).toBeNull();
    expect(execs.some((a) => a[1] === "kickstart")).toBe(true);
    expect(execs.filter((a) => a[1] === "bootout")).toHaveLength(1); // 登録し直しの前の bootout だけ
    expect(files.has(AGENT_PLIST_PATH)).toBe(true); // plist は残る
    const plist = files.get(AGENT_PLIST_PATH) ?? "";
    expect(plist).toContain("<key>RunAtLoad</key><false/>");
    expect(plist).not.toContain('"$@"'); // 終了コードのラッパーは付けない
  });

  it("parseArgs: オプションと -- の後のコマンドを読む", () => {
    const { options } = parseArgs([
      "--label",
      "io.quartetto.x",
      "--env",
      "PATH=/usr/bin:/bin",
      "--timeout",
      "30",
      "--",
      "xcodebuild",
      "-version",
    ]);
    expect(options.label).toBe("io.quartetto.x");
    expect(options.env).toEqual({ PATH: "/usr/bin:/bin" });
    expect(options.timeoutMs).toBe(30000);
    expect(options.command).toEqual(["xcodebuild", "-version"]);
    expect(() => parseArgs(["--label"])).toThrow();
    expect(() => parseArgs([])).toThrow();
  });
});
