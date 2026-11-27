// qt-relay の中継セッション (6.13, RL-03)。
// ssh の ProxyCommand として動き、標準入出力を Hub の中継エンドポイントへつなぐ。
// 標準出力は SSH のバイト列そのものなので、余計な文字は一切出さない。
export const UP_CHUNK_BYTES = 64 * 1024; // up は最大 64KiB ずつ (RL-03)
export const DOWN_REOPEN_MS = 55_000; // down は55秒ごとに張り直す (RL-03)

type FetchFn = typeof fetch;

/** up の送信。seq は0からの連番で、前の送信が終わってから次を送る */
export class UpSender {
  private seq = 0;
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly post: (seq: number, data: Uint8Array) => Promise<void>) {}

  get nextSeq(): number {
    return this.seq;
  }

  send(data: Uint8Array): Promise<void> {
    for (let off = 0; off < data.length; off += UP_CHUNK_BYTES) {
      const chunk = data.subarray(off, off + UP_CHUNK_BYTES);
      const seq = this.seq++;
      this.tail = this.tail.then(() => this.post(seq, chunk));
    }
    return this.tail;
  }

  async flush(): Promise<void> {
    await this.tail;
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
