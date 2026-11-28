#!/usr/bin/env node
// qt-muse のコマンド (MU-03)。出力は標準出力に JSON 1行。
// MU-05: 終了コードは 0=成功、1=操作の失敗、2=引数の誤り、3=要素が見つからない (driver_error)。
import { readFileSync, realpathSync } from "node:fs";
import { DriverError, MuseDriver, type MuseTaskSummary } from "./driver.js";
import type { MuseStatus } from "./state.js";

export type { MuseTaskSummary };

export interface DriverLike {
  submit(goal: string): Promise<{ task_url: string; state: "running" }>;
  status(taskUrl: string): Promise<MuseStatus>;
  history(taskUrl: string): Promise<{ task_url: string; messages: string[] }>;
  list(limit: number): Promise<{ tasks: MuseTaskSummary[] }>;
  reply(taskUrl: string, text: string): Promise<{ ok: true }>;
  approve(taskUrl: string): Promise<{ ok: true }>;
  cancel(taskUrl: string): Promise<{ ok: true }>;
}

export const EXIT = { ok: 0, failure: 1, usage: 2, driver: 3 } as const;

export class UsageError extends Error {}

export interface ParsedArgs {
  command: string;
  options: Record<string, string>;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const [command, ...rest] = argv;
  if (
    !command ||
    !["submit", "status", "history", "list", "reply", "approve", "cancel"].includes(command)
  ) {
    throw new UsageError(
      "usage: qt-muse <submit|status|history|list|reply|approve|cancel> [--goal-file <path> | --goal <text>] [--task <url>] [--text <text>] [--limit <n>]",
    );
  }
  const options: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i];
    const value = rest[i + 1];
    if (!flag?.startsWith("--") || value === undefined) {
      throw new UsageError(`引数の組み立てが不正です: ${rest.join(" ")}`);
    }
    options[flag.slice(2)] = value;
  }
  return { command, options };
}

function goalText(options: Record<string, string>): string {
  if (options["goal-file"]) return readFileSync(options["goal-file"], "utf8");
  if (options.goal) return options.goal;
  throw new UsageError("submit には --goal-file か --goal が要ります");
}

function taskUrl(options: Record<string, string>): string {
  const url = options.task;
  if (!url) throw new UsageError("--task <url> が要ります");
  return url;
}

/** list の件数。既定は 20 (FIX-21) */
function listLimit(options: Record<string, string>): number {
  const raw = options.limit;
  if (raw === undefined) return 20;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new UsageError(`--limit は1以上の整数で指定してください: ${raw}`);
  }
  return n;
}

export async function runCommand(driver: DriverLike, parsed: ParsedArgs): Promise<unknown> {
  switch (parsed.command) {
    case "submit":
      return driver.submit(goalText(parsed.options));
    case "status":
      return driver.status(taskUrl(parsed.options));
    case "history":
      return driver.history(taskUrl(parsed.options));
    case "list":
      return driver.list(listLimit(parsed.options));
    case "reply": {
      const text = parsed.options.text;
      if (!text) throw new UsageError("reply には --text が要ります");
      return driver.reply(taskUrl(parsed.options), text);
    }
    case "approve":
      return driver.approve(taskUrl(parsed.options));
    case "cancel":
      return driver.cancel(taskUrl(parsed.options));
    default:
      throw new UsageError(`unknown command ${parsed.command}`);
  }
}

export async function main(argv: string[], driver: DriverLike = new MuseDriver()): Promise<number> {
  try {
    const parsed = parseArgs(argv);
    const out = await runCommand(driver, parsed);
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return EXIT.ok;
  } catch (err) {
    if (err instanceof UsageError) {
      process.stdout.write(`${JSON.stringify({ state: "failed", error: err.message })}\n`);
      return EXIT.usage;
    }
    if (err instanceof DriverError) {
      process.stdout.write(
        `${JSON.stringify({ state: "driver_error", error: err.message, diagnostics: err.diagnostics })}\n`,
      );
      return EXIT.driver;
    }
    process.stdout.write(
      `${JSON.stringify({ state: "failed", error: err instanceof Error ? err.message : String(err) })}\n`,
    );
    return EXIT.failure;
  }
}

// シンボリックリンク経由の起動でも一致するよう、実パスで比べる
const entryUrl = process.argv[1] ? `file://${realpathSync(process.argv[1])}` : "";
if (import.meta.url === entryUrl) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
