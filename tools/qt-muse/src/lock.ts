// プロファイルの排他ロック (FIX-24)。
// launchPersistentContext は同じプロファイルを2つ開けず、同時実行が
// 「既存のブラウザ セッションで開いています」で失敗していた。
// プロファイルを使う前にロックを取り、使用中なら最大120秒待つ。
import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";

export class LockTimeoutError extends Error {}

export interface LockHandle {
  release(): void;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function acquireLock(
  lockPath: string,
  opts: { timeoutMs?: number; pollMs?: number } = {},
): Promise<LockHandle> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const pollMs = opts.pollMs ?? 500;
  const start = Date.now();
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx");
      writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      closeSync(fd);
      return {
        release() {
          try {
            unlinkSync(lockPath);
          } catch {
            // 解放の失敗は無視する (次回の生存確認で回収される)
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      // 保持者がすでに終了していれば、残ったロックを回収して取り直す
      let holderPid: number | null = null;
      try {
        const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown };
        holderPid = typeof parsed.pid === "number" ? parsed.pid : null;
      } catch {
        holderPid = null;
      }
      if (holderPid !== null && holderPid !== process.pid && !pidAlive(holderPid)) {
        try {
          unlinkSync(lockPath);
        } catch {
          // 競合したら次の周回で扱う
        }
        continue;
      }
      if (Date.now() - start >= timeoutMs) {
        throw new LockTimeoutError(
          `qt-muse のプロファイルは使用中です (保持 pid: ${holderPid ?? "不明"})。${Math.round(timeoutMs / 1000)} 秒待っても空きませんでした`,
        );
      }
      await sleep(pollMs);
    }
  }
}
