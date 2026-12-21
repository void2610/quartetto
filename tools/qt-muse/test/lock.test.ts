import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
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

it("照会の方が先に目覚めても待っている送信を追い越さず、古い解放は後続を消さない", async () => {
  const path = tempLockPath();
  vi.useFakeTimers();
  try {
    const first = await acquireLock(path);
    const order: string[] = [];
    const queued = acquireLock(path, { pollMs: 500 }).then((lock) => {
      order.push("send");
      return lock;
    });
    const fast = acquireLock(path, { pollMs: 50 }).then((lock) => {
      order.push("read");
      return lock;
    });
    first.release();
    await vi.advanceTimersByTimeAsync(500);
    const second = await queued;
    first.release();
    await expect(acquireLock(path, { timeoutMs: 0 })).rejects.toBeInstanceOf(LockTimeoutError);
    expect(order).toEqual(["send"]);
    second.release();
    await vi.advanceTimersByTimeAsync(50);
    (await fast).release();
    expect(order).toEqual(["send", "read"]);
    expect(readdirSync(`${path}.queue`)).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("待機中に終了したプロセスの札だけを取り除き、権限不足の保持者は保護する", async () => {
  const path = tempLockPath();
  const first = await acquireLock(path);
  first.release();
  const queue = `${path}.queue`;
  writeFileSync(join(queue, "0000000000000001-2097151-abcd"), "");
  const next = await acquireLock(path, { timeoutMs: 0 });
  expect(readdirSync(queue)).toEqual([]);
  next.release();
  writeFileSync(path, JSON.stringify({ pid: 2097151 }));
  const kill = vi.spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error(), { code: "EPERM" });
  });
  try {
    await expect(acquireLock(path, { timeoutMs: 0 })).rejects.toBeInstanceOf(LockTimeoutError);
  } finally {
    kill.mockRestore();
  }
});
