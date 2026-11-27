// qt-relay の中継セッション (6.13, RL-03)。
// ssh の ProxyCommand として動き、標準入出力を Hub の中継エンドポイントへつなぐ。
// 標準出力は SSH のバイト列そのものなので、余計な文字は一切出さない。
export const UP_CHUNK_BYTES = 64 * 1024; // up は最大 64KiB ずつ (RL-03)
export const DOWN_REOPEN_MS = 55_000; // down は55秒ごとに張り直す (RL-03)

type FetchFn = typeof fetch;

/** 同時に飛ばす up の POST の上限 (FIX-20)。Hub は seq の到着順を問わず保持して順に流す (RL-03) */
export const UP_MAX_IN_FLIGHT = 8;
/** 受け付け済み (送信中＋待ち) の上限。これを超えたら send が待つ (背圧) */
export const UP_MAX_BUFFERED = 16;

/**
 * up の送信 (FIX-20)。seq は0からの連番で割り、POST は最大 UP_MAX_IN_FLIGHT 件まで
 * 並行に飛ばす。1件ずつ往復を待つとプロキシ越しの遅延で詰まるため。
 * send は受け付け (背圧の範囲内) で戻り、flush が全件の完了を待つ
 */
export class UpSender {
  private seq = 0;
  private inFlight = 0;
  private failure: unknown = null;
  private readonly queue: { seq: number; data: Uint8Array }[] = [];
  private slotWaiters: (() => void)[] = [];
  private drainWaiters: (() => void)[] = [];

  constructor(
    private readonly post: (seq: number, data: Uint8Array) => Promise<void>,
    private readonly maxInFlight: number = UP_MAX_IN_FLIGHT,
    private readonly maxBuffered: number = UP_MAX_BUFFERED,
  ) {}

  get nextSeq(): number {
    return this.seq;
  }

  async send(data: Uint8Array): Promise<void> {
    for (let off = 0; off < data.length; off += UP_CHUNK_BYTES) {
      if (this.failure) throw this.failure;
      while (this.inFlight + this.queue.length >= this.maxBuffered) {
        await new Promise<void>((resolve) => this.slotWaiters.push(resolve));
        if (this.failure) throw this.failure;
      }
      const chunk = data.subarray(off, off + UP_CHUNK_BYTES);
      this.queue.push({ seq: this.seq++, data: chunk });
      this.pump();
    }
  }

  private pump(): void {
    while (this.inFlight < this.maxInFlight && this.queue.length > 0) {
      const item = this.queue.shift();
      if (!item) break;
      this.inFlight++;
      this.post(item.seq, item.data).then(
        () => this.settled(),
        (err: unknown) => {
          this.failure ??= err;
          this.settled();
        },
      );
    }
  }

  private settled(): void {
    this.inFlight--;
    this.pump();
    const slots = this.slotWaiters;
    this.slotWaiters = [];
    for (const wake of slots) wake();
    if (this.inFlight === 0 && this.queue.length === 0) {
      const drains = this.drainWaiters;
      this.drainWaiters = [];
      for (const wake of drains) wake();
    }
  }

  async flush(): Promise<void> {
    while (this.inFlight > 0 || this.queue.length > 0) {
      await new Promise<void>((resolve) => this.drainWaiters.push(resolve));
    }
    if (this.failure) throw this.failure;
  }
}

/** down の受信済みバイト数と、張り直しの判定 */
export class DownTracker {
  received = 0;
  private connectionStartedAt: number;

  constructor(now: number) {
    this.connectionStartedAt = now;
  }

  note(bytes: number): void {
    this.received += bytes;
  }

  markReopen(now: number): void {
    this.connectionStartedAt = now;
  }

  shouldReopen(now: number, reopenMs: number = DOWN_REOPEN_MS): boolean {
    return now - this.connectionStartedAt >= reopenMs;
  }
}

export interface RelaySessionDeps {
  fetchFn: FetchFn;
  hubUrl: string;
  token: string;
  host: string;
  input: AsyncIterable<Uint8Array>;
  output: { write: (chunk: Uint8Array) => void };
  now?: () => number;
  reopenMs?: number;
}

export interface RelaySessionResult {
  stream: string;
  bytesUp: number;
  bytesDown: number;
}

export async function runRelaySession(deps: RelaySessionDeps): Promise<RelaySessionResult> {
  const now = deps.now ?? (() => Date.now());
  const reopenMs = deps.reopenMs ?? DOWN_REOPEN_MS;
  const base = `${deps.hubUrl.replace(/\/+$/, "")}/v1/relay/${encodeURIComponent(deps.host)}`;
  const headers = { Authorization: `Bearer ${deps.token}` };

  const openRes = await deps.fetchFn(`${base}/open`, { method: "POST", headers });
  if (!openRes.ok) {
    throw new Error(
      `qt-relay: open に失敗しました (${openRes.status}): ${await openRes.text().catch(() => "")}`,
    );
  }
  const { stream } = (await openRes.json()) as { stream: string };

  const tracker = new DownTracker(now());
  let closing = false;

  const downLoop = (async () => {
    while (!closing) {
      tracker.markReopen(now());
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), reopenMs);
      try {
        const res = await deps.fetchFn(`${base}/${stream}/down?from=${tracker.received}`, {
          headers,
          signal: ac.signal,
        });
        if (res.status === 404) return; // stream はもう無い
        if (!res.ok || !res.body) {
          throw new Error(`qt-relay: down に失敗しました (${res.status})`);
        }
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.length > 0) {
            deps.output.write(value);
            tracker.note(value.length);
          }
        }
      } catch (err) {
        if (closing) return;
        if (ac.signal.aborted) continue; // 55秒の張り直し (RL-03)
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }
  })();

  const sender = new UpSender(async (seq, data) => {
    const res = await deps.fetchFn(`${base}/${stream}/up?seq=${seq}`, {
      method: "POST",
      headers,
      body: data as BodyInit,
    });
    if (!res.ok) {
      throw new Error(
        `qt-relay: up に失敗しました (${res.status}): ${await res.text().catch(() => "")}`,
      );
    }
  });

  let bytesUp = 0;
  try {
    for await (const chunk of deps.input) {
      if (chunk.length === 0) continue;
      bytesUp += chunk.length;
      await sender.send(chunk);
    }
    await sender.flush();
  } finally {
    // 標準入力が閉じたら close する (RL-03)。新しい down は張らず、今の接続が残りを受け切って終わる
    closing = true;
    await deps
      .fetchFn(`${base}/${stream}/close`, { method: "POST", headers })
      .catch(() => undefined);
  }
  await downLoop;
  return { stream, bytesUp, bytesDown: tracker.received };
}
