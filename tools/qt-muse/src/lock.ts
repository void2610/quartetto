// プロファイルの排他ロック (FIX-24)。
// launchPersistentContext は同じプロファイルを2つ開けず、同時実行が
// 「既存のブラウザ セッションで開いています」で失敗していた。
// プロファイルを使う前にロックを取り、使用中なら最大120秒待つ。
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export class LockTimeoutError extends Error {}

export interface LockHandle {
  release(): void;
}

// 権限不足などで確認できないプロセスからはロックを奪わない。
export function processExited(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function remove(path: string) {
  try {
    unlinkSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

function holder(path: string): { pid: number; ticket?: string } | null {
  try {
    const record = JSON.parse(readFileSync(path, "utf8"));
    return Number.isSafeInteger(record?.pid) && record.pid > 0 ? record : null;
  } catch {
    return null;
  }
}

// 複数の Runner と Monitor が同じ待ち行列を見る。待ち札には PID と一意な
// 接尾辞を付けるので、異常終了した待ち手の回収で後続の札を消すことはない。
const ticketPattern = /^(\d{16})-(\d+)-[\da-f-]+$/;
function queueHead(queue: string) {
  for (const name of readdirSync(queue).sort()) {
    const match = ticketPattern.exec(name);
    if (!match) continue;
    if (!processExited(Number(match[2]))) return name;
    remove(join(queue, name));
  }
  return null;
}

export async function acquireLock(
  lockPath: string,
  opts: { timeoutMs?: number; pollMs?: number } = {},
): Promise<LockHandle> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const pollMs = opts.pollMs ?? 250;
  const start = Date.now();
  const queue = `${lockPath}.queue`;
  mkdirSync(queue, { recursive: true, mode: 0o700 });
  // 同じミリ秒に入った逐次呼出しも順番を守る。同時に登録した場合だけ接尾辞で決める。
  const last = readdirSync(queue)
    .filter((name) => ticketPattern.test(name))
    .sort()
    .at(-1);
  const order = Math.max(start, last ? Number(last.slice(0, 16)) + 1 : 0);
  const ticket = `${String(order).padStart(16, "0")}-${process.pid}-${randomUUID()}`;
  const file = join(queue, ticket);
  writeFileSync(
    file,
    JSON.stringify({ pid: process.pid, at: new Date(start).toISOString(), ticket }),
    { flag: "wx", mode: 0o600 },
  );
  try {
    for (;;) {
      if (queueHead(queue) === ticket) {
        try {
          // 旧版と同じパスを使い、空のファイルが見える瞬間を作らない。
          linkSync(file, lockPath);
          return {
            release() {
              if (holder(lockPath)?.ticket === ticket) remove(lockPath);
            },
          };
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        }
        const active = holder(lockPath);
        if (active && processExited(active.pid)) {
          const current = holder(lockPath);
          if (current?.pid === active.pid && current.ticket === active.ticket) remove(lockPath);
          continue;
        }
      }
      const left = timeoutMs - (Date.now() - start);
      if (left <= 0)
        throw new LockTimeoutError(
          `qt-muse のプロファイルは使用中です (保持 pid: ${holder(lockPath)?.pid ?? "不明"})。${Math.round(timeoutMs / 1000)} 秒待っても空きませんでした`,
        );
      await new Promise((resolve) => setTimeout(resolve, Math.min(left, pollMs)));
    }
  } finally {
    remove(file);
  }
}
