import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LockTimeoutError, acquireLock } from "../src/lock.js";

function tempLockPath(): string {
  return join(mkdtempSync(join(tmpdir(), "qt-muse-lock-")), "qt-muse.lock");
}

describe("プロファイルのロック (FIX-24)", () => {
  it("取って解放すれば、また取れる", async () => {
    const path = tempLockPath();
    const first = await acquireLock(path, { timeoutMs: 1_000 });
    first.release();
    const second = await acquireLock(path, { timeoutMs: 1_000 });
    second.release();
  });

  it("使用中なら待ち、時間切れで LockTimeoutError になる", async () => {
    const path = tempLockPath();
    const held = await acquireLock(path, { timeoutMs: 1_000 });
    const started = Date.now();
    await expect(acquireLock(path, { timeoutMs: 300, pollMs: 50 })).rejects.toBeInstanceOf(
      LockTimeoutError,
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
    held.release();
  });

  it("保持者が終了したロックは回収して取れる", async () => {
    const path = tempLockPath();
    // 存在しないはずの pid を保持者として書いておく
    writeFileSync(path, JSON.stringify({ pid: 2_097_151, at: new Date().toISOString() }));
    const lock = await acquireLock(path, { timeoutMs: 1_000 });
    lock.release();
  });
});
