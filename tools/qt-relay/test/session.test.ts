import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { parseArgs, resolveConfig, wireTermination } from "../src/cli.js";
import {
  DownTracker,
  type RelayWebSocket,
  UP_CHUNK_BYTES,
  UpSender,
  runRelaySession,
} from "../src/session.js";

const STREAM = "a".repeat(32);

// Hub の中継を模した fake fetch。down は「今ある分を返して、close されるまで開いたまま」にする
class FakeRelay {
  upPosts: { seq: number; data: Uint8Array }[] = [];
  downFroms: number[] = [];
  closeCount = 0;
  downBytes = new Uint8Array(0);
  private downWaiters: (() => void)[] = [];
  private closed = false;
  /** 最初の down 応答を途中で切る (from の追跡を見るため) */
  cutFirstDownAfter: number | null = null;
  private cutUsed = false;
  /** /close の応答を返さない (abort されるまで pend する) */
  hangClose = false;

  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(url);
    const parts = u.pathname.split("/").filter(Boolean); // ["v1","relay",host,...]
    if (parts[3] === "open") {
      return Response.json({ stream: STREAM });
    }
    if (parts[4] === "up") {
      const data = new Uint8Array(await new Response(init?.body as BodyInit).arrayBuffer());
      this.upPosts.push({ seq: Number(u.searchParams.get("seq")), data });
      return Response.json({ ok: true });
    }
    if (parts[4] === "down") {
      const from = Number(u.searchParams.get("from") ?? "0");
      this.downFroms.push(from);
      return new Response(this.downStream(from), {
        headers: { "Content-Type": "application/octet-stream" },
      });
    }
    if (parts[4] === "close") {
      this.closeCount += 1;
      this.closed = true;
      this.wake();
      if (this.hangClose) {
        // 実物の fetch と同じく、signal の abort で reject する
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) return;
          if (signal.aborted) {
            reject(new Error("aborted"));
            return;
          }
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      return Response.json({ ok: true });
    }
    return new Response("not found", { status: 404 });
  };

  pushDown(data: Uint8Array): void {
    const next = new Uint8Array(this.downBytes.length + data.length);
    next.set(this.downBytes);
    next.set(data, this.downBytes.length);
    this.downBytes = next;
    this.wake();
  }

  private wake(): void {
    const waiters = this.downWaiters;
    this.downWaiters = [];
    for (const w of waiters) w();
  }

  private downStream(from: number): ReadableStream<Uint8Array> {
    let offset = from;
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        for (;;) {
          if (offset < this.downBytes.length) {
            let end = this.downBytes.length;
            const cut = !this.cutUsed && this.cutFirstDownAfter !== null;
            if (cut) {
              end = Math.min(end, from + (this.cutFirstDownAfter as number));
            }
            controller.enqueue(this.downBytes.subarray(offset, end));
            offset = end;
            if (cut && offset - from >= (this.cutFirstDownAfter as number)) {
              this.cutUsed = true;
              controller.close(); // 応答が途中で切れたふりをする
            }
            return;
          }
          if (this.closed) {
            controller.close();
            return;
          }
          await new Promise<void>((resolve) => this.downWaiters.push(resolve));
        }
      },
    });
  }
}

async function* inputOf(chunks: Uint8Array[]): AsyncIterable<Uint8Array> {
  for (const chunk of chunks) yield chunk;
}

describe("UpSender (RL-03)", () => {
  it("64KiB ごとに割り、seq を連番で送る", async () => {
    const posts: { seq: number; size: number }[] = [];
    const sender = new UpSender(async (seq, data) => {
      posts.push({ seq, size: data.length });
    });
    await sender.send(new Uint8Array(UP_CHUNK_BYTES * 2 + 10));
    await sender.flush();
    expect(posts).toEqual([
      { seq: 0, size: UP_CHUNK_BYTES },
      { seq: 1, size: UP_CHUNK_BYTES },
      { seq: 2, size: 10 },
    ]);
    expect(sender.nextSeq).toBe(3);
  });

  it("POST を並行に飛ばす (FIX-20)。往復の遅延があっても詰まらない", async () => {
    let concurrent = 0;
    let maxConcurrent = 0;
    const sender = new UpSender(async () => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise((r) => setTimeout(r, 30));
      concurrent--;
    });
    const started = Date.now();
    await sender.send(new Uint8Array(UP_CHUNK_BYTES * 8));
    await sender.flush();
    // 直列なら 8 件 × 30ms = 240ms 以上かかる。並行ならその半分未満で終わる
    expect(maxConcurrent).toBeGreaterThan(1);
    expect(Date.now() - started).toBeLessThan(120);
  });

  it("失敗は flush で伝わる", async () => {
    const sender = new UpSender(async (seq) => {
      if (seq === 1) throw new Error("boom");
    });
    await sender.send(new Uint8Array(UP_CHUNK_BYTES * 3));
    await expect(sender.flush()).rejects.toThrow("boom");
  });
});

describe("DownTracker (RL-03)", () => {
  it("受信済みバイト数を数え、55秒で張り直しと判定する", () => {
    const tracker = new DownTracker(1000);
    tracker.note(5);
    tracker.note(3);
    expect(tracker.received).toBe(8);
    expect(tracker.shouldReopen(1000 + 54_999)).toBe(false);
    expect(tracker.shouldReopen(1000 + 55_000)).toBe(true);
    tracker.markReopen(2000);
    expect(tracker.shouldReopen(2000 + 54_999)).toBe(false);
  });
});

describe("runRelaySession (RL-03)", () => {
  it("open → up (連番) → down → close の流れで双方向に流す", async () => {
    const relay = new FakeRelay();
    const written: Uint8Array[] = [];
    const big = new Uint8Array(UP_CHUNK_BYTES + 5).fill(7);
    const session = runRelaySession({
      webSocket: null,
      fetchFn: relay.fetch as typeof fetch,
      hubUrl: "https://hub.example/",
      token: "token",
      host: "mac-b",
      input: inputOf([big, new TextEncoder().encode("x")]),
      output: { write: (c) => written.push(c) },
      reopenMs: 60_000,
    });
    // 入力が流れ終わる前に届いた down を模す
    relay.pushDown(new TextEncoder().encode("banner\n"));
    const result = await session;
    expect(result.stream).toBe(STREAM);
    expect(relay.upPosts.map((p) => p.seq)).toEqual([0, 1, 2]);
    expect(relay.upPosts.map((p) => p.data.length)).toEqual([UP_CHUNK_BYTES, 5, 1]);
    expect(relay.closeCount).toBe(1);
    expect(written.map((c) => new TextDecoder().decode(c)).join("")).toBe("banner\n");
    expect(result.bytesDown).toBe(7);
    expect(result.bytesUp).toBe(UP_CHUNK_BYTES + 6);
  });

  it("down の応答が途中で切れたら、受信済みの位置から張り直す", async () => {
    const relay = new FakeRelay();
    relay.cutFirstDownAfter = 2;
    relay.pushDown(new TextEncoder().encode("hello"));
    const written: Uint8Array[] = [];
    const result = await runRelaySession({
      webSocket: null,
      fetchFn: relay.fetch as typeof fetch,
      hubUrl: "https://hub.example",
      token: "token",
      host: "mac-b",
      input: inputOf([new Uint8Array([1])]),
      output: { write: (c) => written.push(c) },
      reopenMs: 60_000,
    });
    expect(written.map((c) => new TextDecoder().decode(c)).join("")).toBe("hello");
    expect(relay.downFroms).toEqual([0, 2]);
    expect(result.bytesDown).toBe(5);
  });

  it("open が失敗したらエラーを投げる", async () => {
    const failing = async () => new Response("agent offline", { status: 503 });
    await expect(
      runRelaySession({
        webSocket: null,
        fetchFn: failing as typeof fetch,
        hubUrl: "https://hub.example",
        token: "token",
        host: "mac-b",
        input: inputOf([]),
        output: { write: () => undefined },
      }),
    ).rejects.toThrow(/open に失敗/);
  });

  /** 入力が永遠に来ない入力 (セッションが生き続ける状態を模す) */
  const neverInput: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      return { next: () => new Promise<IteratorResult<Uint8Array>>(() => {}) };
    },
  };
  const tick = (ms = 50): Promise<void> => new Promise((r) => setTimeout(r, ms));

  it("FIX-29: シグナルで終わったときに /close が送られる", async () => {
    const relay = new FakeRelay();
    const controller = new AbortController();
    const session = runRelaySession({
      webSocket: null,
      fetchFn: relay.fetch as typeof fetch,
      hubUrl: "https://hub.example",
      token: "token",
      host: "mac-b",
      input: neverInput,
      output: { write: () => undefined },
      reopenMs: 60_000,
      signal: controller.signal,
    });
    await tick();
    controller.abort();
    const result = await session;
    expect(relay.closeCount).toBe(1);
    expect(result.terminated).toBe(true);
  });

  it("FIX-29: 標準出力への書き込みが失敗 (EPIPE) したら /close が送られる", async () => {
    const relay = new FakeRelay();
    const session = runRelaySession({
      webSocket: null,
      fetchFn: relay.fetch as typeof fetch,
      hubUrl: "https://hub.example",
      token: "token",
      host: "mac-b",
      input: neverInput,
      output: {
        write: () => {
          throw new Error("write EPIPE");
        },
      },
      reopenMs: 60_000,
    });
    await tick();
    relay.pushDown(new TextEncoder().encode("banner\n"));
    const result = await session;
    expect(relay.closeCount).toBe(1);
    expect(result.terminated).toBe(true);
  });

  it("FIX-29: /close の応答が返らなくてもタイムアウトで終わる", async () => {
    const relay = new FakeRelay();
    relay.hangClose = true;
    const started = Date.now();
    const result = await runRelaySession({
      webSocket: null,
      fetchFn: relay.fetch as typeof fetch,
      hubUrl: "https://hub.example",
      token: "token",
      host: "mac-b",
      input: inputOf([new Uint8Array([1])]),
      output: { write: () => undefined },
      reopenMs: 60_000,
      closeTimeoutMs: 100,
    });
    expect(relay.closeCount).toBe(1);
    expect(result.terminated).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("wireTermination (FIX-29)", () => {
  it("SIGTERM / SIGHUP / SIGINT で abort する", () => {
    for (const sig of ["SIGTERM", "SIGHUP", "SIGINT"]) {
      const proc = new EventEmitter();
      const stdout = new EventEmitter();
      const controller = new AbortController();
      wireTermination(controller, proc, stdout);
      proc.emit(sig);
      expect(controller.signal.aborted).toBe(true);
    }
  });

  it("標準出力の EPIPE で abort し、それ以外のエラーでは abort しない", () => {
    const proc = new EventEmitter();
    const stdout = new EventEmitter();
    const controller = new AbortController();
    wireTermination(controller, proc, stdout);
    stdout.emit("error", Object.assign(new Error("boom"), { code: "EIO" }));
    expect(controller.signal.aborted).toBe(false);
    stdout.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    expect(controller.signal.aborted).toBe(true);
  });
});

describe("cli の引数と環境変数", () => {
  it("connect <host> だけを受ける", () => {
    expect(parseArgs(["connect", "mac-b"])).toEqual({ host: "mac-b" });
    expect(() => parseArgs(["connect"])).toThrow(/usage/);
    expect(() => parseArgs(["status", "mac-b"])).toThrow(/usage/);
  });

  it("トークンは QT_HUB_TOKEN を優先し、無ければ HUB_TOKEN", () => {
    expect(
      resolveConfig({ QT_HUB_URL: "https://h", QT_HUB_TOKEN: "a", HUB_TOKEN: "b" }).token,
    ).toBe("a");
    expect(resolveConfig({ QT_HUB_URL: "https://h", HUB_TOKEN: "b" }).token).toBe("b");
    expect(() => resolveConfig({ HUB_TOKEN: "b" })).toThrow(/QT_HUB_URL/);
    expect(() => resolveConfig({ QT_HUB_URL: "https://h" })).toThrow(/QT_HUB_TOKEN/);
  });

  it("QT_HUB_TOKEN_FILE があれば、そのファイルのトークンを環境変数より優先する (FIX-32)", () => {
    const reads: string[] = [];
    const readFile = (path: string) => {
      reads.push(path);
      return "relay-token-mac-a\n";
    };
    const config = resolveConfig(
      { QT_HUB_URL: "https://h", QT_HUB_TOKEN_FILE: "/run/secrets/t", QT_HUB_TOKEN: "a" },
      readFile,
    );
    expect(config).toEqual({ hubUrl: "https://h", token: "relay-token-mac-a" });
    expect(reads).toEqual(["/run/secrets/t"]);
  });

  it("QT_HUB_TOKEN_FILE が空なら読まずに従来どおり環境変数を使う", () => {
    const readFile = () => {
      throw new Error("読まれないはず");
    };
    expect(
      resolveConfig({ QT_HUB_URL: "https://h", QT_HUB_TOKEN_FILE: " ", HUB_TOKEN: "b" }, readFile)
        .token,
    ).toBe("b");
  });

  it("QT_HUB_TOKEN_FILE が読めない・中身が無いときは環境変数へ落とさず失敗する", () => {
    const env = { QT_HUB_URL: "https://h", QT_HUB_TOKEN_FILE: "/run/secrets/t", HUB_TOKEN: "b" };
    expect(() =>
      resolveConfig(env, () => {
        throw new Error("ENOENT");
      }),
    ).toThrow(/QT_HUB_TOKEN_FILE \(\/run\/secrets\/t\) を読めませんでした/);
    expect(() => resolveConfig(env, () => "\n")).toThrow(/有効なトークンがありません/);
    expect(() => resolveConfig(env, () => "two words")).toThrow(/有効なトークンがありません/);
  });
});

class FakeWs {
  binaryType = "blob";
  bufferedAmount = 0;
  sent: string[] = [];
  url = "";
  headers: Record<string, string> = {};
  closedByClient: number | null = null;
  private listeners: Record<string, ((event: { code?: number; data?: unknown }) => void)[]> = {};

  addEventListener(type: string, listener: (event: { code?: number; data?: unknown }) => void) {
    this.listeners[type] ??= [];
    this.listeners[type].push(listener);
  }
  emit(type: string, event: { code?: number; data?: unknown } = {}) {
    for (const l of this.listeners[type] ?? []) l(event);
  }
  send(data: Uint8Array) {
    this.sent.push(new TextDecoder().decode(data));
  }
  close(code = 1000) {
    this.closedByClient = code;
    queueMicrotask(() => this.emit("close", { code }));
  }
}

describe("中継の WebSocket", () => {
  it("1 本の WebSocket で送り受けし、HTTP の口を呼ばない", async () => {
    const relay = new FakeRelay();
    const ws = new FakeWs();
    const written: string[] = [];
    let releaseInput: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      releaseInput = resolve;
    });
    async function* input(): AsyncIterable<Uint8Array> {
      yield new TextEncoder().encode("ls\n");
      await held;
    }
    const session = runRelaySession({
      webSocket: (url, headers) => {
        ws.url = url;
        ws.headers = headers;
        queueMicrotask(() => ws.emit("open"));
        return ws as unknown as RelayWebSocket;
      },
      fetchFn: relay.fetch as typeof fetch,
      hubUrl: "https://hub.example/",
      token: "token",
      host: "mac-b",
      input: input(),
      output: { write: (c) => written.push(new TextDecoder().decode(c)) },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    ws.emit("message", { data: new TextEncoder().encode("file.txt\n").buffer });
    ws.emit("close", { code: 1000 });
    releaseInput();
    const result = await session;
    expect(ws.url).toBe("wss://hub.example/v1/relay/mac-b/ws");
    expect(ws.headers.Authorization).toBe("Bearer token");
    expect(ws.binaryType).toBe("arraybuffer");
    expect(ws.sent).toEqual(["ls\n"]);
    expect(written).toEqual(["file.txt\n"]);
    expect(result).toMatchObject({ stream: "ws", bytesUp: 3, bytesDown: 9, terminated: false });
    expect(relay.upPosts).toHaveLength(0);
  });

  it("開けなければ HTTP の口に戻り、入力を失わない", async () => {
    const relay = new FakeRelay();
    const session = runRelaySession({
      webSocket: () => {
        const ws = new FakeWs();
        queueMicrotask(() => ws.emit("error"));
        return ws as unknown as RelayWebSocket;
      },
      fetchFn: relay.fetch as typeof fetch,
      hubUrl: "https://hub.example",
      token: "token",
      host: "mac-b",
      input: inputOf([new TextEncoder().encode("ls\n")]),
      output: { write: () => undefined },
      reopenMs: 60_000,
    });
    await session;
    expect(relay.upPosts.map((p) => new TextDecoder().decode(p.data))).toEqual(["ls\n"]);
    expect(relay.closeCount).toBe(1);
  });
});
