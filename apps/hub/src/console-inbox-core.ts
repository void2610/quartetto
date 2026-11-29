// ConsoleInbox の状態機械 (CN-12)。Durable Object の薄いアダプタ (console-inbox.ts) から使う。
// 伝言が届いたら待っている者を全員起こし、時間切れなら false を返す。

export class ConsoleInboxCore {
  private waiters = new Set<() => void>();

  get waiterCount(): number {
    return this.waiters.size;
  }

  /** 伝言が届いたことを知らせる。起こした待ちの数を返す */
  notify(): number {
    const current = [...this.waiters];
    this.waiters.clear();
    for (const resolve of current) resolve();
    return current.length;
  }

  /** 次の伝言まで最大 timeoutMs 待つ。届けば true、時間切れなら false */
  wait(timeoutMs: number): Promise<boolean> {
    if (timeoutMs <= 0) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(done);
        resolve(false);
      }, timeoutMs);
      const done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this.waiters.add(done);
    });
  }
}
