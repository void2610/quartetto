import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseBriefHeaders } from "@quartetto/core/pure/brief";
import { isValidId } from "@quartetto/core/pure/ids";
import {
  MuseNotSent,
  type MuseRun,
  isMuseNotSentReason,
  isMusePlaceholderThread,
  isMuseThread,
  parseMuseRun,
} from "@quartetto/core/pure/muse-run";
import { errors } from "playwright-core";
import type { DriverLike } from "./cli.js";
import { type LockHandle, LockTimeoutError, acquireLock, processExited } from "./lock.js";
import { BeforeMuseSend } from "./submit.js";

type Driver = Pick<
  DriverLike,
  "recover" | "submit" | "status" | "reply" | "history" | "cancel" | "archive" | "restart"
>;

/** lease を持たない操作は、ブラウザの再起動だけを受け付ける */
function isRestartRequest(stdin: string) {
  try {
    const data = JSON.parse(stdin) as Record<string, unknown> | null;
    return data?.op === "restart" && Object.keys(data).length === 1;
  } catch {
    return false;
  }
}

export const RUNNER_STATUS_BUDGET_MS = 25_000;

export class MissingMuseReceiptError extends Error {}

type Owner = Pick<MuseRun, "lease_id" | "task_id">;
type Pending = Owner & { digest: string };

function record(
  path: string,
  owner: Pending,
  fields:
    | { task_url: string }
    | { not_sent: MuseNotSent["reason"] }
    | { attempted_at: number }
    | { checked_at: number },
) {
  const tmp = `${path}.${randomUUID()}`;
  writeFileSync(tmp, JSON.stringify({ ...owner, ...fields }), {
    mode: 0o600,
    flag: "wx",
    flush: true,
  });
  renameSync(tmp, path);
}

class PendingReceipt extends Error {
  constructor(
    readonly pending: Pending,
    readonly checkedAt: number,
  ) {
    super("Muse の送信結果を確認できないため再送を保留します");
  }
}

function load(path: string, { lease_id, task_id }: Owner, digest?: string) {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new MissingMuseReceiptError("Muse の起動記録がありません");
  }
  const receipt = JSON.parse(text);
  if (receipt?.lease_id !== lease_id || receipt.task_id !== task_id)
    throw new Error("Muse の起動記録と担当が一致しません");
  if (digest !== undefined && receipt.digest !== digest)
    throw new Error("同じ lease の指示書が異なります");
  if (isMuseThread(receipt.task_url)) return { task_url: receipt.task_url as string };
  // 旧版は送信直後の仮の URL (/thread/new) を記録していた。開き直すと空の
  // サイドチャットになるため、送信済みで会話が未確定の記録として照合し直す。
  const placeholder = isMusePlaceholderThread(receipt.task_url);
  if (
    (receipt.task_url !== undefined && !placeholder) ||
    typeof receipt.digest !== "string" ||
    !/^[0-9a-f]{64}$/.test(receipt.digest)
  )
    throw new Error("Muse の起動記録を確認できません");
  const pending = { lease_id, task_id, digest: receipt.digest };
  if (placeholder) throw new PendingReceipt(pending, 0);
  if (isMuseNotSentReason(receipt.not_sent) && receipt.attempted_at === undefined)
    throw new MuseNotSent(receipt.not_sent, lease_id, task_id);
  // Enter 直前に preparing_pid は消える。旧版や送信後の記録ではプロセスが
  // いなくても送信済みかもしれないので、この経路で枠は返さない。
  if (
    receipt.attempted_at === undefined &&
    receipt.checked_at === undefined &&
    processExited(receipt.preparing_pid)
  ) {
    record(path, pending, { not_sent: "controller_stopped" });
    throw new MuseNotSent("controller_stopped", lease_id, task_id);
  }
  throw new PendingReceipt(
    pending,
    receipt.preparing_pid !== undefined
      ? Number.POSITIVE_INFINITY
      : typeof receipt.checked_at === "number"
        ? receipt.checked_at
        : 0,
  );
}

// 同じ lease の再送はロックを取る前に照合する。送信結果は一時ファイルから
// 置き換える。途中で落ちたら送信段階が残り、指示を再送しない。
async function submitOnce(
  driver: Driver,
  request: MuseRun,
  directory: string,
  profileLock: string | null,
  goal: string,
) {
  const { lease_id, task_id } = request;
  const owner = { lease_id, task_id };
  const path = join(directory, `${lease_id}.json`);
  const headers = parseBriefHeaders(goal);
  if (headers.lease_id !== lease_id || headers.task_id !== task_id)
    throw new Error("Muse の指示書と担当が一致しません");
  const digest = createHash("sha256").update(goal).digest("hex");
  if (existsSync(path)) {
    const receipt = load(path, owner, digest);
    return { task_url: receipt.task_url, state: "running" };
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const pending = { ...owner, digest };
  writeFileSync(path, JSON.stringify({ ...pending, preparing_pid: process.pid }), {
    mode: 0o600,
    flag: "wx",
    flush: true,
  });
  let attempted = false;
  let lock: LockHandle | undefined;
  try {
    if (profileLock)
      lock = await acquireLock(profileLock).catch((e: unknown) => {
        if (e instanceof LockTimeoutError) throw new BeforeMuseSend("profile_busy");
        throw e;
      });
    const result = await driver.submit(goal, () => {
      record(path, pending, { attempted_at: Date.now() });
      attempted = true;
    });
    if (!isMuseThread(result.task_url)) throw new Error("Muse のサイドチャットを確認できません");
    record(path, pending, { task_url: result.task_url });
    return result;
  } catch (e) {
    if (attempted) throw e;
    if (!(e instanceof BeforeMuseSend)) {
      // 送信フックに未対応の操作先や例外からは未送信を推定しない。
      record(path, pending, { attempted_at: Date.now() });
      throw e;
    }
    record(path, pending, { not_sent: e.reason });
    throw new MuseNotSent(e.reason, lease_id, task_id);
  } finally {
    lock?.release();
  }
}

// 確定済みの照合はロック不要。未確定だけ、専用プロファイルが空いたときに
// ブラウザを開き直す。送信や承認は行わず、見つからないことは未送信とみなさない。
async function lookup(
  driver: Driver,
  path: string,
  owner: Owner,
  profileLock: string | null,
  refresh: boolean,
) {
  const recent = (error: unknown) =>
    !(error instanceof PendingReceipt) ||
    Date.now() - error.checkedAt < (refresh ? 15_000 : 5 * 60_000);
  try {
    return load(path, owner);
  } catch (error) {
    if (!profileLock || !driver.recover || recent(error)) throw error;
    const lock = await acquireLock(profileLock, {
      timeoutMs: refresh ? 2_000 : 500,
      pollMs: 100,
    }).catch(() => null);
    if (!lock) throw error;
    try {
      // 待っている間に送信が完了している場合がある。
      try {
        return load(path, owner);
      } catch (next) {
        if (!(next instanceof PendingReceipt) || recent(next)) throw next;
        record(path, next.pending, { checked_at: Date.now() });
        const task_url = await driver.recover(next.pending).catch(() => null);
        if (!isMuseThread(task_url)) throw next;
        record(path, next.pending, { task_url });
        return { task_url };
      }
    } finally {
      lock.release();
    }
  }
}

export async function runMuseRequest(
  driver: Driver,
  stdin: string,
  directory: string,
  profileLock: string | null = null,
) {
  if (isRestartRequest(stdin)) {
    // 送信や状態の照会と重ねないよう、通常の操作と同じ待ち時間でロックを取る
    const lock = profileLock ? await acquireLock(profileLock) : null;
    try {
      return await driver.restart();
    } finally {
      lock?.release();
    }
  }
  const request = parseMuseRun(stdin);
  const { args } = request;
  if (args[0] === "submit" && args[1] === "--goal" && args[2] && args.length === 3)
    return submitOnce(driver, request, directory, profileLock, args[2]);
  const stopRecheck = args[0] === "status" && args.at(-1) === "--short-profile-lock";
  if (stopRecheck) request.args = args.slice(0, -1);
  const refresh = args.length === 2 && args[1] === "--refresh";
  if ((args.length === 1 || refresh) && args[0] === "lookup")
    return lookup(
      driver,
      join(directory, `${request.lease_id}.json`),
      request,
      profileLock,
      refresh,
    );
  if (!profileLock) return runParsedMuseRequest(driver, request, directory, stopRecheck);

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
  const { task_url } = load(path, owner);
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
