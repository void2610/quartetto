#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
// qt-muse のコマンド (MU-03)。出力は標準出力に JSON 1行。
// MU-05: 終了コードは 0=成功、1=操作の失敗、2=引数の誤り、3=要素が見つからない (driver_error)。
import { pathToFileURL } from "node:url";
import { MuseNotSent } from "@quartetto/core/pure/muse-run";
import type { QtReportOwner } from "@quartetto/core/pure/report";
import { parseApiBody } from "./api.js";
import {
  type ApproveResult,
  type ArchiveResult,
  type ChatMessage,
  DriverError,
  MuseDriver,
  type MuseTaskSummary,
  PROFILE_DIR,
} from "./driver.js";
import { type LockHandle, LockTimeoutError, acquireLock } from "./lock.js";
import type { PanelSnapshot } from "./panel.js";
import { MissingMuseReceiptError, runMuseDecision, runMuseRequest } from "./runner.js";
import { MUSE_BASE_URL } from "./selectors.js";
import type { MuseStatus } from "./state.js";
import { BeforeMuseSend } from "./submit.js";

export type { ApproveResult, ArchiveResult, ChatMessage, MuseTaskSummary };

export interface DriverLike {
  submit(goal: string, beforeSend?: () => void): Promise<{ task_url: string; state: "running" }>;
  recover?(owner: { lease_id: string; task_id: string; digest: string }): Promise<string | null>;
  status(
    taskUrl: string,
    owner?: QtReportOwner,
    identityTokens?: readonly string[],
    budgetMs?: number,
    reason?: "poll" | "stop-recheck",
  ): Promise<MuseStatus>;
  history(taskUrl: string, last?: number, dir?: string): Promise<{ messages: ChatMessage[] }>;
  list(limit: number): Promise<{ tasks: MuseTaskSummary[] }>;
  panel(taskUrl: string, limit: number): Promise<PanelSnapshot>;
  reply(taskUrl: string, text: string): Promise<{ ok: true; queued?: true }>;
  approve(taskUrl: string, leaseId?: string, card?: string): Promise<ApproveResult>;
  approveSite(taskUrl: string, domain: string, leaseId?: string): Promise<ApproveResult>;
  approveAuto(taskUrl: string, leaseId?: string): Promise<ApproveResult>;
  deny(taskUrl: string, card?: string): Promise<{ ok: true; chat_title?: string }>;
  cancel(taskUrl: string): Promise<{ ok: true; clicked?: boolean; diagnostics: string }>;
  archive(taskUrl: string): Promise<ArchiveResult>;
  usage(): Promise<{ windows: unknown[]; measured_at: string }>;
  restart(): Promise<{ state: "restarted"; stopped: number; sign_in: string }>;
  exportLogin(dir: string): Promise<{ ok: true; cookies: number }>;
  importLogin(dir: string): Promise<{ ok: true; cookies: number }>;
  record(
    dir: string,
    lockPath?: string | null,
  ): Promise<{ ok: true; screens: number; requests: number; dir: string }>;
  api(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }>;
  files(verb: string, path: string, from?: string, out?: string): Promise<unknown>;
}

export const EXIT = { ok: 0, failure: 1, usage: 2, driver: 3 } as const;

export class UsageError extends Error {}

export interface ParsedArgs {
  command: string;
  options: Record<string, string>;
}

const COMMANDS = [
  "submit",
  "status",
  "history",
  "list",
  "panel",
  "reply",
  "approve",
  "decision",
  "deny",
  "cancel",
  "archive",
  "usage",
  "restart",
  "export-login",
  "import-login",
  "record",
  "api",
  "files",
] as const;

export function parseArgs(argv: string[]): ParsedArgs {
  const [command, ...rest] = argv;
  if (!command || !(COMMANDS as readonly string[]).includes(command)) {
    throw new UsageError(
      "usage: qt-muse <submit|status|history|list|panel|reply|approve|decision|deny|cancel|archive|usage|restart|export-login|import-login|record|api|files> [--goal-file <path> | --goal <text>] [--task <url>] [--lease-id <id> --task-id <id>] [--identity-token <text> ...] [--text <text>] [--limit <n>] [--last <n>] [--dir <path>] [--site <domain>] [--path <path>] [--from <path>] [--body-file <path>]",
    );
  }
  const options: Record<string, string> = {};
  let pairs = rest;
  // api と files は動詞やパスを位置引数で取る
  if (command === "api") {
    const [method, path, ...tail] = rest;
    if (!method || !path) {
      throw new UsageError("usage: qt-muse api <METHOD> <path> [--body-file <file>]");
    }
    options.method = method;
    options.path = path;
    pairs = tail;
  }
  if (command === "files") {
    const [verb, ...tail] = rest;
    if (!verb || !["ls", "cat", "put", "rm"].includes(verb)) {
      throw new UsageError(
        "usage: qt-muse files <ls|cat|put|rm> --path <path> [--from <file>] [--out <file>]",
      );
    }
    options.verb = verb;
    pairs = tail;
  }
  for (let i = 0; i < pairs.length; i += 2) {
    const flag = pairs[i];
    const value = pairs[i + 1];
    if (!flag?.startsWith("--") || value === undefined) {
      throw new UsageError(`引数の組み立てが不正です: ${rest.join(" ")}`);
    }
    const key = flag.slice(2);
    // status の固有文字列は複数渡せる。改行でつないで identityTokens で分ける
    options[key] = key === "identity-token" && options[key] ? `${options[key]}\n${value}` : value;
  }
  return { command, options };
}

function goalText(options: Record<string, string>): string {
  if (options["goal-file"]) return readFileSync(options["goal-file"], "utf8");
  if (options.goal) return options.goal;
  throw new UsageError("submit には --goal-file か --goal が要ります");
}

/** status の --lease-id と --task-id。両方あれば、報告に書き落とされた番号をこれで補う */
export function reportOwner(options: Record<string, string>): QtReportOwner | undefined {
  const lease = options["lease-id"];
  const task = options["task-id"];
  return lease && task ? { lease_id: lease, task_id: task } : undefined;
}

/** status の --identity-token。活動項目や詳細に出れば、その lease の裏付けになる固有文字列 */
export function identityTokens(options: Record<string, string>): string[] {
  return (options["identity-token"] ?? "")
    .split("\n")
    .map((token) => token.trim())
    .filter(Boolean);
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

/** history の --last。未指定なら全件 (FIX-24) */
function lastCount(options: Record<string, string>): number | undefined {
  const raw = options.last;
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new UsageError(`--last は1以上の整数で指定してください: ${raw}`);
  }
  return n;
}

function loginDir(options: Record<string, string>): string {
  const dir = options.dir;
  if (!dir) throw new UsageError("export-login と import-login には --dir <path> が要ります");
  return dir;
}

function dirOption(options: Record<string, string>, what: string): string {
  const dir = options.dir;
  if (!dir) throw new UsageError(`${what} には --dir <path> が要ります`);
  return dir;
}

export async function runCommand(
  driver: DriverLike,
  parsed: ParsedArgs,
  lockPath: string | null = null,
): Promise<unknown> {
  switch (parsed.command) {
    case "submit":
      return driver.submit(goalText(parsed.options));
    case "status":
      return driver.status(
        taskUrl(parsed.options),
        reportOwner(parsed.options),
        identityTokens(parsed.options),
      );
    case "history":
      return driver.history(taskUrl(parsed.options), lastCount(parsed.options), parsed.options.dir);
    case "list":
      return driver.list(listLimit(parsed.options));
    case "panel":
      return driver.panel(parsed.options.task ?? MUSE_BASE_URL, listLimit(parsed.options));
    case "reply": {
      const text = parsed.options.text;
      if (!text) throw new UsageError("reply には --text が要ります");
      return driver.reply(taskUrl(parsed.options), text);
    }
    case "decision":
      return runMuseDecision(driver, parsed.options, join(dirname(PROFILE_DIR), "runner"));
    case "approve":
      // 手動のドメイン指定とは別に、Worker の監視と同じ順で許可ボタンを選ぶ。
      if (parsed.options["auto-approve"] === "true") {
        return driver.approveAuto(taskUrl(parsed.options), parsed.options["lease-id"]);
      }
      return parsed.options.site
        ? driver.approveSite(
            taskUrl(parsed.options),
            parsed.options.site,
            parsed.options["lease-id"],
          )
        : driver.approve(taskUrl(parsed.options), parsed.options["lease-id"]);
    case "deny":
      return driver.deny(taskUrl(parsed.options));
    case "cancel":
      return driver.cancel(taskUrl(parsed.options));
    case "archive":
      return driver.archive(taskUrl(parsed.options));
    case "usage":
      return driver.usage();
    case "restart":
      return driver.restart();
    case "export-login":
      return driver.exportLogin(loginDir(parsed.options));
    case "import-login":
      return driver.importLogin(loginDir(parsed.options));
    case "record":
      return driver.record(dirOption(parsed.options, "record"), lockPath);
    case "api": {
      const body =
        parsed.options["body-file"] !== undefined
          ? parseApiBody(readFileSync(parsed.options["body-file"], "utf8"))
          : undefined;
      return driver.api(parsed.options.method ?? "", parsed.options.path ?? "", body);
    }
    case "files": {
      const path = parsed.options.path;
      if (!path) throw new UsageError("files には --path <path> が要ります");
      if (parsed.options.verb === "put" && !parsed.options.from) {
        throw new UsageError("files put には --from <file> が要ります");
      }
      if (parsed.options.out !== undefined && parsed.options.verb !== "cat") {
        throw new UsageError("--out は files cat だけで使えます");
      }
      return driver.files(parsed.options.verb ?? "", path, parsed.options.from, parsed.options.out);
    }
    default:
      throw new UsageError(`unknown command ${parsed.command}`);
  }
}

export async function main(
  argv: string[],
  driver: DriverLike = new MuseDriver(),
  lockPath: string | null = null,
): Promise<number> {
  let lock: LockHandle | null = null;
  try {
    const parsed = argv.length === 1 && argv[0] === "runner" ? null : parseArgs(argv);
    // Runner は操作ごとにロックを取る。record は画面ごとに取って放す。
    // 定期的な使用量の確認で Worker の送信を待たせ続けない。
    if (lockPath && parsed && parsed.command !== "record")
      lock = await acquireLock(
        lockPath,
        parsed.command === "usage" ? { timeoutMs: 500, pollMs: 100 } : undefined,
      );
    const out = parsed
      ? await runCommand(driver, parsed, lockPath)
      : await runMuseRequest(
          driver,
          readFileSync(0, "utf8"),
          join(dirname(PROFILE_DIR), "runner"),
          lockPath,
        );
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return EXIT.ok;
  } catch (err) {
    if (err instanceof UsageError) {
      process.stdout.write(`${JSON.stringify({ state: "failed", error: err.message })}\n`);
      return EXIT.usage;
    }
    if (err instanceof MuseNotSent) {
      const { lease_id, task_id, reason } = err;
      process.stdout.write(
        `${JSON.stringify({ state: "not_submitted", lease_id, task_id, reason, error: err.message })}\n`,
      );
      return EXIT.failure;
    }
    if (err instanceof BeforeMuseSend && err.reason === "sign_in_required") {
      process.stdout.write(
        `${JSON.stringify({ state: "sign_in_required", error: err.message })}\n`,
      );
      return EXIT.failure;
    }
    if (err instanceof MissingMuseReceiptError) {
      process.stdout.write(
        `${JSON.stringify({ state: "missing_launch_receipt", error: err.message })}\n`,
      );
      return EXIT.failure;
    }
    if (err instanceof LockTimeoutError) {
      process.stdout.write(
        `${JSON.stringify({ state: "busy", busy_reason: "profile_lock", error: err.message })}\n`,
      );
      return EXIT.failure;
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
  } finally {
    lock?.release();
  }
}

/** パイプへの書き込みは非同期で、すぐ process.exit すると 64KiB を超えた分が捨てられる。書き終わりを待って終える */
export function exitAfterFlush(
  stream: { write: (chunk: string, callback: () => void) => boolean },
  exit: (code: number) => void,
  code: number,
): void {
  stream.write("", () => exit(code));
}

/** コマンドとして動かす。bin/qt-muse.mjs が作り直した dist を読み込んでから呼ぶ */
export function runCli(argv: string[]): void {
  // ロックはプロファイルの隣に置き、どのコピーの qt-muse からでも同じロックで競合させる
  const lockPath = join(dirname(PROFILE_DIR), "qt-muse.lock");
  main(argv, new MuseDriver(), lockPath).then((code) =>
    exitAfterFlush(process.stdout, (c) => process.exit(c), code),
  );
}

// シンボリックリンク経由の起動でも一致するよう、実パスで比べる
const entryUrl = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : "";
if (import.meta.url === entryUrl) runCli(process.argv.slice(2));
