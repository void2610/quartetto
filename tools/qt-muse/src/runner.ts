import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseBriefHeaders } from "@quartetto/core/pure/brief";
import { isValidId } from "@quartetto/core/pure/ids";
import { type MuseRun, isMuseThread, parseMuseRun } from "@quartetto/core/pure/muse-run";
import { errors } from "playwright-core";
import type { DriverLike } from "./cli.js";
import { acquireLock } from "./lock.js";

type Driver = Pick<DriverLike, "submit" | "status" | "reply" | "history" | "cancel" | "archive">;

export const RUNNER_STATUS_BUDGET_MS = 25_000;

export class MissingMuseReceiptError extends Error {}

function load(path: string, { lease_id, task_id }: { lease_id: string; task_id: string }) {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new MissingMuseReceiptError("Muse の起動記録がありません");
  }
  const record = JSON.parse(text);
  if (record?.lease_id !== lease_id || record.task_id !== task_id)
    throw new Error("Muse の起動記録と担当が一致しません");
  if (!isMuseThread(record.task_url))
    throw new Error("Muse の送信結果を確認できないため再送を保留します");
  return { task_url: record.task_url as string, digest: record.digest };
}

export async function runMuseRequest(
  driver: Driver,
  stdin: string,
  directory: string,
  profileLock: string | null = null,
) {
  const request = parseMuseRun(stdin);
  const { args } = request;
  const stopRecheck = args[0] === "status" && args.at(-1) === "--short-profile-lock";
  if (stopRecheck) request.args = args.slice(0, -1);
  // Lookup only reads the receipt and validates its owner. The completed
  // receipt is published by atomic rename; a pending receipt stays unusable.
  if (!profileLock || (args.length === 1 && args[0] === "lookup"))
    return runParsedMuseRequest(driver, request, directory, stopRecheck);

  // A routine browser observation should yield quickly to the current holder.
  // Only the exact owned cancel operation may opt into a short acquisition.
  const shortCancel =
    args.length === 4 &&
    args[0] === "cancel" &&
    args[1] === "--task" &&
    args[3] === "--short-profile-lock";
  const lock = await acquireLock(
    profileLock,
    args[0] === "status"
      ? { timeoutMs: stopRecheck ? 2_000 : 500, pollMs: 100 }
      : shortCancel
        ? { timeoutMs: 2_000, pollMs: 100 }
        : undefined,
  );
  try {
    return await runParsedMuseRequest(driver, request, directory, stopRecheck);
  } finally {
    lock.release();
  }
}

async function runParsedMuseRequest(
  driver: Driver,
  request: MuseRun,
  directory: string,
  stopRecheck: boolean,
) {
  const { lease_id, task_id, args } = request;
  const [command, flag, value, ...rest] = args;
  const path = join(directory, `${lease_id}.json`);
  const owner = { lease_id, task_id };
  if (command === "submit" && flag === "--goal" && value && !rest.length) {
    const headers = parseBriefHeaders(value);
    if (headers.lease_id !== lease_id || headers.task_id !== task_id)
      throw new Error("Muse の指示書と担当が一致しません");
    const digest = createHash("sha256").update(value).digest("hex");
    if (existsSync(path)) {
      const receipt = load(path, owner);
      if (receipt.digest !== digest) throw new Error("同じ lease の指示書が異なります");
      return { task_url: receipt.task_url, state: "running" };
    }
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    // ブラウザで送信した直後に通信が途絶えても同じ作業をもう一度依頼しない。
    writeFileSync(path, JSON.stringify({ ...owner, digest }), {
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
    const result = await driver.submit(value);
    if (!isMuseThread(result.task_url)) throw new Error("Muse のサイドチャットを確認できません");
    const tmp = `${path}.${randomUUID()}`;
    writeFileSync(tmp, JSON.stringify({ ...owner, digest, task_url: result.task_url }), {
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
    renameSync(tmp, path);
    return result;
  }
  const { task_url } = load(path, owner);
  if (command === "lookup" && args.length === 1) return { task_url };
  if (flag !== "--task" || value !== task_url)
    throw new Error("Muse の操作先が起動記録と異なります");
  // ファイル入出力・権限の承認・任意の API 操作はこの入口から受け取らない。
  if (
    command === "status" &&
    rest.length >= 4 &&
    rest.length % 2 === 0 &&
    rest[0] === "--lease-id" &&
    rest[1] === lease_id &&
    rest[2] === "--task-id" &&
    rest[3] === task_id &&
    rest.slice(4).every((v, i) => i % 2 === 1 || v === "--identity-token")
  ) {
    const status = await driver
      .status(
        task_url,
        owner,
        rest.slice(4).filter((_, i) => i % 2 === 1),
        RUNNER_STATUS_BUDGET_MS,
        stopRecheck ? "stop-recheck" : "poll",
      )
      .catch((error: unknown) => {
        if (!(error instanceof errors.TimeoutError)) throw error;
        return { state: "busy" as const, observation_timed_out: true as const };
      });
    if (status.state === "busy") return status;
    return status.state === "needs_approval" && status.permission_request
      ? {
          ...status,
          permission_digest: permissionDigest(status.permission_request),
          // この画面には要求ごとの識別子・機械可読の許可範囲がない。
          approval_evidence: "text_only" as const,
        }
      : status;
  }
  if (command === "reply" && rest.length === 2 && rest[0] === "--text" && rest[1])
    return driver.reply(task_url, rest[1]);
  if (
    command === "cancel" &&
    (!rest.length || (rest.length === 1 && rest[0] === "--short-profile-lock"))
  )
    return driver.cancel(task_url);
  if (!rest.length) {
    if (command === "history") return driver.history(task_url);
    if (command === "archive") return driver.archive(task_url);
  }
  throw new Error("Runner が依頼できない Muse 操作です");
}

export function permissionDigest(text: string) {
  return createHash("sha256").update(text.replace(/\s+/g, " ").trim()).digest("hex");
}

export function permissionMismatch(expected: string | undefined, text: string | null) {
  if (expected === undefined) return null;
  return text && permissionDigest(text) === expected
    ? null
    : "許可の内容が変わっています。現在の内容を確認してください";
}

export async function runMuseDecision(
  driver: Pick<DriverLike, "approve" | "deny">,
  options: Record<string, string>,
  directory: string,
) {
  const lease_id = options["lease-id"];
  const task_id = options["task-id"];
  if (!lease_id || !isValidId("lease", lease_id) || !task_id || !isValidId("task", task_id))
    throw new Error("Muse の担当を確認できません");
  const { task_url } = load(join(directory, `${lease_id}.json`), { lease_id, task_id });
  const card = options.card;
  if (task_url !== options.task || !card || !/^[0-9a-f]{64}$/.test(card))
    throw new Error("Muse の操作先か許可の内容が異なります");
  if (options.choice === "approve") return driver.approve(task_url, lease_id, card);
  if (options.choice === "deny") return driver.deny(task_url, card);
  throw new Error("Muse の承認か拒否を指定してください");
}
