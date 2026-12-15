#!/usr/bin/env node
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
// qt-gui-run: Mac の GUI セッションでコマンドを1回だけ動かす (FIX-27)。
// 使い方:
//   qt-gui-run [--label <label>] [--workdir <dir>] [--stdout <path>]
//              [--stderr <path>] [--env KEY=VALUE ...] [--timeout <秒>]
//              [--keep] -- <コマンド...>
// 終了コードはコマンドのものをそのまま返す。使い方の誤りは 2、
// 二重起動や bootstrap の失敗は 1。
import { pathToFileURL } from "node:url";
import { type GuiRunDeps, GuiRunError, type GuiRunOptions, runGuiCommand } from "./run.js";

export interface ParsedArgs {
  options: GuiRunOptions;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const options: GuiRunOptions = { command: [] };
  const env: Record<string, string> = {};
  let i = 0;
  const take = (flag: string): string => {
    const value = argv[++i];
    if (value === undefined) throw new Error(`${flag} には値が必要です`);
    return value;
  };
  for (; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--") {
      options.command = argv.slice(i + 1);
      break;
    }
    switch (arg) {
      case "--label":
        options.label = take(arg);
        break;
      case "--workdir":
        options.workdir = take(arg);
        break;
      case "--stdout":
        options.stdoutPath = take(arg);
        break;
      case "--stderr":
        options.stderrPath = take(arg);
        break;
      case "--env": {
        const pair = take(arg);
        const eq = pair.indexOf("=");
        if (eq <= 0) throw new Error(`--env は KEY=VALUE の形にしてください: ${pair}`);
        env[pair.slice(0, eq)] = pair.slice(eq + 1);
        break;
      }
      case "--timeout":
        options.timeoutMs = Number(take(arg)) * 1000;
        break;
      case "--keep":
        options.keep = true;
        break;
      default:
        // -- が無い場合は、未知の引数から先をコマンドとして扱う
        options.command = argv.slice(i);
        i = argv.length;
        break;
    }
  }
  if (Object.keys(env).length > 0) options.env = env;
  if (options.command.length === 0) throw new Error("コマンドが指定されていません (-- の後に書く)");
  return { options };
}

function realDeps(): GuiRunDeps {
  return {
    exec: (argv) =>
      new Promise((resolve) => {
        const [bin, ...rest] = argv as [string, ...string[]];
        execFile(bin, rest, { encoding: "utf8" }, (err, stdout, stderr) => {
          const code =
            err && typeof (err as { code?: unknown }).code === "number"
              ? ((err as { code: number }).code as number)
              : err
                ? 1
                : 0;
          resolve({ exitCode: code, stdout: String(stdout), stderr: String(stderr) });
        });
      }),
    writeFile: (path, content) => writeFile(path, content, "utf8"),
    readFile: (path) => readFile(path, "utf8"),
    exists: async (path) => {
      try {
        await access(path);
        return true;
      } catch {
        return false;
      }
    },
    remove: (path) => rm(path, { force: true }),
    mkdirp: async (path) => {
      await mkdir(path, { recursive: true });
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    uid: async () => process.getuid?.() ?? 0,
    home: homedir(),
    randomSuffix: () => randomBytes(3).toString("hex"),
  };
}

async function main(): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`qt-gui-run: ${err instanceof Error ? err.message : String(err)}`);
    console.error(
      "使い方: qt-gui-run [--label L] [--workdir D] [--stdout P] [--stderr P] [--env K=V ...] [--timeout 秒] [--keep] -- <コマンド...>",
    );
    return 2;
  }
  const deps = realDeps();
  try {
    const result = await runGuiCommand(deps, parsed.options);
    if (parsed.options.keep) {
      console.log(`qt-gui-run: ${result.label} を GUI セッションで起動しました`);
      return 0;
    }
    // コマンドの出力はそのまま呼び出し側へ返す
    const out = await deps.readFile(result.stdoutPath).catch(() => "");
    if (out) process.stdout.write(out);
    const errOut = await deps.readFile(result.stderrPath).catch(() => "");
    if (errOut) process.stderr.write(errOut);
    return result.exitCode ?? 1;
  } catch (err) {
    if (err instanceof GuiRunError) {
      console.error(`qt-gui-run: ${err.message}`);
      return 1;
    }
    console.error(`qt-gui-run: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code));
}
