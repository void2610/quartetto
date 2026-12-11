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

/** /close の送信につけるタイムアウト (FIX-29)。終了処理がここで詰まらないようにする */
export const CLOSE_TIMEOUT_MS = 3000;

export interface RelaySessionDeps {
  fetchFn: FetchFn;
  hubUrl: string;
  token: string;
  host: string;
  input: AsyncIterable<Uint8Array>;
  output: { write: (chunk: Uint8Array) => void };
  now?: () => number;
  reopenMs?: number;
  /** FIX-29: シグナルや EPIPE で終わるときに abort される。abort されたら /close を送って終わる */
  signal?: AbortSignal;
  /** /close のタイムアウト (ミリ秒)。既定は CLOSE_TIMEOUT_MS */
  closeTimeoutMs?: number;
  /** 中継の WebSocket の作り方。null なら HTTP の口だけを使う。省くと Node の組み込みを使う */
  webSocket?: RelayWebSocketFactory | null;
}

export interface RelaySessionResult {
  stream: string;
  bytesUp: number;
  bytesDown: number;
  /** シグナルや EPIPE で終わったとき true (FIX-29) */
  terminated: boolean;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** WebSocket のうち、中継で使う部分 (Node の組み込みの WebSocket。テストでは代役を渡す) */
export interface RelayWebSocket {
  binaryType: string;
  readonly bufferedAmount: number;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "open" | "close" | "error",
    listener: (event: { code?: number }) => void,
  ): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
}

export type RelayWebSocketFactory = (
  url: string,
  headers: Record<string, string>,
) => RelayWebSocket;

/** Node の組み込みの WebSocket (undici) は headers を受ける。無い Node では null を返し HTTP の口を使う */
export function defaultWebSocketFactory(): RelayWebSocketFactory | null {
  const Ctor = (globalThis as { WebSocket?: new (url: string, init: unknown) => RelayWebSocket })
    .WebSocket;
  if (!Ctor) return null;
  return (url, headers) => new Ctor(url, { headers });
}

export const WS_OPEN_TIMEOUT_MS = 15_000;
/** 送り待ちがこれを超えたら標準入力を読むのを待つ (背圧) */
export const WS_MAX_BUFFERED_BYTES = 1024 * 1024;

function openWebSocket(
  factory: RelayWebSocketFactory,
  url: string,
  headers: Record<string, string>,
): Promise<RelayWebSocket | null> {
  return new Promise((resolve) => {
    let settled = false;
    let ws: RelayWebSocket;
    const settle = (value: RelayWebSocket | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        ws?.close();
      } catch {
        // 開く前の close の失敗は無視する
      }
      settle(null);
    }, WS_OPEN_TIMEOUT_MS);
    try {
      ws = factory(url, headers);
      ws.binaryType = "arraybuffer";
    } catch {
      settle(null);
      return;
    }
    ws.addEventListener("open", () => settle(ws));
    ws.addEventListener("error", () => settle(null));
    ws.addEventListener("close", () => settle(null));
  });
}

function bytesOf(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

/**
 * 中継に 1 本の WebSocket でつなぐ (open・up・down・close を HTTP で呼ぶと 1 接続で 18 回前後の呼び出しになる)。
 * 開けなければ HTTP の口に戻る。開く前は標準入力を読まないので、戻っても失うバイトは無い
 */
export async function runRelaySession(deps: RelaySessionDeps): Promise<RelaySessionResult> {
  const factory = deps.webSocket === undefined ? defaultWebSocketFactory() : deps.webSocket;
  if (factory) {
    const base = `${deps.hubUrl.replace(/\/+$/, "")}/v1/relay/${encodeURIComponent(deps.host)}`;
    const ws = await openWebSocket(factory, `${base.replace(/^http/, "ws")}/ws`, {
      Authorization: `Bearer ${deps.token}`,
    });
    if (ws) return runOverWebSocket(deps, ws);
  }
  return runRelaySessionHttp(deps);
}

async function runOverWebSocket(
  deps: RelaySessionDeps,
  ws: RelayWebSocket,
): Promise<RelaySessionResult> {
  const closeTimeoutMs = deps.closeTimeoutMs ?? CLOSE_TIMEOUT_MS;
  let terminated = false;
  let closedCode: number | null = null;
  let closedByUs = false;
  let wakeStop: () => void = () => {};
  const stopped = new Promise<void>((resolve) => {
    wakeStop = resolve;
  });
  const terminate = (): void => {
    if (terminated) return;
    terminated = true;
    wakeStop();
  };
  if (deps.signal) {
    if (deps.signal.aborted) terminate();
    else deps.signal.addEventListener("abort", terminate, { once: true });
  }
  let bytesDown = 0;
  ws.addEventListener("message", (event) => {
    const bytes = bytesOf(event.data);
    if (!bytes || bytes.length === 0) return;
    try {
      deps.output.write(bytes);
    } catch {
      // 標準出力が壊れた (EPIPE)。読み手はもういないので終了する
      terminate();
      return;
    }
    bytesDown += bytes.length;
  });
  let wakeClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    wakeClosed = resolve;
  });
  const onClosed = (event: { code?: number }): void => {
    closedCode ??= event.code ?? 1006;
    wakeClosed();
  };
  ws.addEventListener("close", onClosed);
  ws.addEventListener("error", onClosed);

  let bytesUp = 0;
  const pump = (async () => {
    for await (const chunk of deps.input) {
      if (terminated || closedCode !== null) break;
      if (chunk.length === 0) continue;
      ws.send(chunk);
      bytesUp += chunk.length;
      while (ws.bufferedAmount > WS_MAX_BUFFERED_BYTES && closedCode === null && !terminated) {
        await sleep(10);
      }
    }
  })();
  await Promise.race([pump, stopped, closed]);
  if (closedCode === null) {
    closedByUs = true;
    try {
      ws.close(1000, "done");
    } catch {
      // もう閉じている
    }
    await Promise.race([closed, sleep(closeTimeoutMs)]);
  }
  if (!terminated && !closedByUs && closedCode !== 1000) {
    throw new Error(`qt-relay: 中継の WebSocket が閉じました (${closedCode})`);
  }
  return { stream: "ws", bytesUp, bytesDown, terminated };
}

async function runRelaySessionHttp(deps: RelaySessionDeps): Promise<RelaySessionResult> {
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
  const closeTimeoutMs = deps.closeTimeoutMs ?? CLOSE_TIMEOUT_MS;
  let closing = false;

  // FIX-29: ssh はセッション終了時に ProxyCommand をシグナルで終わらせるため、
  // 標準入力の EOF だけに頼ると /close が送られずストリームが残る (RL-06 の上限に当たる)。
  // シグナル (signal) と標準出力の EPIPE (write の失敗) を「終了」として扱い、
  // どちらでも /close を送ってから終わる。
  let terminated = false;
  let wakeTerminate: () => void = () => {};
  const terminatedPromise = new Promise<void>((resolve) => {
    wakeTerminate = resolve;
  });
  const terminate = (): void => {
    if (terminated) return;
    terminated = true;
    wakeTerminate();
  };
  if (deps.signal) {
    if (deps.signal.aborted) terminate();
    else deps.signal.addEventListener("abort", terminate, { once: true });
  }

  const downLoop = (async () => {
    while (!closing && !terminated) {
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
            try {
              deps.output.write(value);
            } catch {
              // 標準出力が壊れた (EPIPE)。読み手はもういないので終了する
              terminate();
              return;
            }
            tracker.note(value.length);
          }
        }
      } catch (err) {
        if (closing || terminated) return;
        if (ac.signal.aborted) continue; // 55秒の張り直し (RL-03)
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }
  })();
  let downError: unknown = null;
  const downDone = downLoop.then(
    () => undefined,
    (err: unknown) => {
      downError = err;
    },
  );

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

  // /close は一度だけ、短いタイムアウトつきで送る (FIX-29)。失敗しても終了は止めない
  let closeSent = false;
  const sendClose = async (): Promise<void> => {
    if (closeSent) return;
    closeSent = true;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), closeTimeoutMs);
    try {
      await deps.fetchFn(`${base}/${stream}/close`, {
        method: "POST",
        headers,
        signal: ac.signal,
      });
    } catch {
      // 終了時の送信は失敗しても投げない
    } finally {
      clearTimeout(timer);
    }
  };

  let bytesUp = 0;
  let upError: unknown = null;
  const pump = (async () => {
    try {
      for await (const chunk of deps.input) {
        if (terminated) break;
        if (chunk.length === 0) continue;
        bytesUp += chunk.length;
        await sender.send(chunk);
      }
      if (!terminated) await sender.flush();
    } catch (err) {
      upError = err;
    }
  })();
  await Promise.race([pump, terminatedPromise]);

  // 終わり方を問わず /close を送る (RL-03, FIX-29)
  closing = true;
  await sendClose();
  if (terminated) {
    // 終了時は down の残りを待ちすぎない
    await Promise.race([downDone, sleep(closeTimeoutMs)]);
  } else {
    // 通常時は今の接続が残りを受け切って終わるのを待つ (RL-03)
    await downDone;
  }
  if (!terminated) {
    if (upError !== null) throw upError;
    if (downError !== null) throw downError;
  }
  return { stream, bytesUp, bytesDown: tracker.received, terminated };
}
