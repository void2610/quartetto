import {
  RELAY_FRAME_CLOSE,
  RELAY_FRAME_DATA,
  RELAY_FRAME_OPEN,
  decodeRelayFrame,
  encodeRelayFrame,
} from "@quartetto/core/pure/relay";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { RelayAgent, type TcpSocketLike, nextBackoffMs } from "../src/agent.js";
import {
  TOKEN_WAIT_MAX_MS,
  hubToWsUrl,
  resolveAgentConfig,
  resolveAgentConfigAsync,
  waitForToken,
} from "../src/cli.js";

const STREAM = "b".repeat(32);

class FakeSocket implements TcpSocketLike {
  written: Uint8Array[] = [];
  ended = false;
  private dataCb: ((data: Uint8Array) => void) | null = null;
  private closeCb: (() => void) | null = null;
  write = (data: Uint8Array): void => {
    this.written.push(data);
  };
  end = (): void => {
    this.ended = true;
  };
  onData = (cb: (data: Uint8Array) => void): void => {
    this.dataCb = cb;
  };
  onClose = (cb: () => void): void => {
    this.closeCb = cb;
  };
  emitData(data: Uint8Array): void {
    this.dataCb?.(data);
  }
  emitClose(): void {
    this.closeCb?.();
  }
}

function setup() {
  const sent: Uint8Array[] = [];
  const sockets: FakeSocket[] = [];
  const agent = new RelayAgent({
    send: (frame) => sent.push(frame),
    connectTcp: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
  });
  return { agent, sent, sockets };
}

describe("RelayAgent (RL-01, RL-02)", () => {
  it("OPEN で接続を作り、DATA を双方向に流し、CLOSE で閉じる", () => {
    const { agent, sent, sockets } = setup();
    agent.handleFrame(encodeRelayFrame(RELAY_FRAME_OPEN, STREAM));
    expect(sockets).toHaveLength(1);

    agent.handleFrame(encodeRelayFrame(RELAY_FRAME_DATA, STREAM, new TextEncoder().encode("ls\n")));
    expect(sockets[0]?.written.map((c) => new TextDecoder().decode(c))).toEqual(["ls\n"]);

    sockets[0]?.emitData(new TextEncoder().encode("file.txt\n"));
    const dataFrame = decodeRelayFrame(sent[0] ?? new Uint8Array());
    expect(dataFrame?.type).toBe(RELAY_FRAME_DATA);
    expect(dataFrame?.streamId).toBe(STREAM);
    expect(new TextDecoder().decode(dataFrame?.payload)).toBe("file.txt\n");

    agent.handleFrame(encodeRelayFrame(RELAY_FRAME_CLOSE, STREAM));
    expect(sockets[0]?.ended).toBe(true);
    expect(agent.openStreams).toBe(0);
  });

  it("sshd 側が閉じたら CLOSE を送る", () => {
    const { agent, sent, sockets } = setup();
    agent.handleFrame(encodeRelayFrame(RELAY_FRAME_OPEN, STREAM));
    sockets[0]?.emitClose();
    const closeFrame = decodeRelayFrame(sent[0] ?? new Uint8Array());
    expect(closeFrame?.type).toBe(RELAY_FRAME_CLOSE);
    expect(agent.openStreams).toBe(0);
  });

  it("壊れたフレームと知らない stream の DATA は捨てる", () => {
    const { agent, sockets } = setup();
    agent.handleFrame(new Uint8Array([9, 9, 9]));
    agent.handleFrame(encodeRelayFrame(RELAY_FRAME_DATA, STREAM, new Uint8Array([1])));
    expect(sockets).toHaveLength(0);
  });

  it("再接続の間隔は1秒から最大30秒 (RL-01)", () => {
    expect(nextBackoffMs(0)).toBe(1000);
    expect(nextBackoffMs(1)).toBe(2000);
    expect(nextBackoffMs(2)).toBe(4000);
    expect(nextBackoffMs(4)).toBe(16000);
    expect(nextBackoffMs(5)).toBe(30000);
    expect(nextBackoffMs(20)).toBe(30000);
  });
});

describe("cli の設定", () => {
  it("Hub の URL を WebSocket の URL に読み替える", () => {
    expect(hubToWsUrl("https://hub.example", "mac-b")).toBe(
      "wss://hub.example/v1/relay/mac-b/agent",
    );
    expect(hubToWsUrl("http://localhost:8787/", "mac-a")).toBe(
      "ws://localhost:8787/v1/relay/mac-a/agent",
    );
  });

  it("トークンは QT_RELAY_TOKEN_FILE のファイルから読む (FIX-15)", () => {
    const fromFile = resolveAgentConfig(
      { QT_HUB_URL: "https://h", QT_RELAY_HOST: "mac-b", QT_RELAY_TOKEN_FILE: "/run/secrets/qt" },
      (path) => (path === "/run/secrets/qt" ? "file-token" : undefined),
    );
    expect(fromFile.token).toBe("file-token");
    expect(() =>
      resolveAgentConfig(
        { QT_HUB_URL: "https://h", QT_RELAY_HOST: "mac-b", QT_RELAY_TOKEN_FILE: "/run/secrets/qt" },
        () => undefined,
      ),
    ).toThrow(/QT_RELAY_TOKEN_FILE/);
    const fromEnv = resolveAgentConfig(
      { QT_HUB_URL: "https://h", QT_RELAY_HOST: "mac-b", RELAY_AGENT_TOKEN: "env-token" },
      () => undefined,
    );
    expect(fromEnv.token).toBe("env-token");
    expect(() => resolveAgentConfig({ QT_RELAY_HOST: "mac-b" }, () => undefined)).toThrow(
      /QT_HUB_URL/,
    );
  });

  it("FIX-28: トークンのファイルが遅れて現れても、1回の起動のまま読み直して接続に進む", async () => {
    let t = 0;
    const sleeps: number[] = [];
    const clock = {
      now: () => t,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        t += ms;
      },
      log: () => {},
    };
    let reads = 0;
    const config = await resolveAgentConfigAsync(
      { QT_HUB_URL: "https://h", QT_RELAY_HOST: "mac-b", QT_RELAY_TOKEN_FILE: "/run/secrets/qt" },
      clock,
      () => (++reads >= 3 ? "late-token" : undefined),
    );
    expect(config.token).toBe("late-token");
    expect(reads).toBe(3);
    // 間隔は広がっていく (1秒 → 2秒)
    expect(sleeps).toEqual([1000, 2000]);
  });

  it("FIX-28: waitForToken は最大10分で諦め、間隔は30秒で頭打ちになる", async () => {
    let t = 0;
    const sleeps: number[] = [];
    const err = await waitForToken(
      {
        read: () => undefined,
        now: () => t,
        sleep: async (ms: number) => {
          sleeps.push(ms);
          t += ms;
        },
        log: () => {},
      },
      "/run/secrets/qt",
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("10 分");
    expect(t).toBeGreaterThanOrEqual(TOKEN_WAIT_MAX_MS);
    expect(Math.max(...sleeps)).toBe(30_000);
    expect(sleeps.slice(0, 3)).toEqual([1000, 2000, 4000]);
  });

  it("FIX-28: トークンが最初から読めれば待たない", async () => {
    const token = await waitForToken(
      {
        read: () => "ready",
        now: () => 0,
        sleep: async () => {
          throw new Error("sleep しないはず");
        },
        log: () => {},
      },
      "/run/secrets/qt",
    );
    expect(token).toBe("ready");
  });
});

describe("WebSocket 越しのフレーム配送", () => {
  let server: WebSocketServer | null = null;
  afterEach(async () => {
    await new Promise<void>((resolve) => {
      if (server) server.close(() => resolve());
      else resolve();
    });
    server = null;
  });

  it("実物の WebSocket で OPEN / DATA / CLOSE が往復する", async () => {
    server = new WebSocketServer({ port: 0 });
    const port = (server.address() as { port: number }).port;

    const hubSide = new Promise<WebSocket>((resolve) => {
      server?.on("connection", (ws) => resolve(ws));
    });
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => resolve());
      ws.on("error", reject);
    });
    const hub = await hubSide;
    // エージェント側: 受けたフレームを芯へ、芯の送信は ws へ
    const liveSockets: FakeSocket[] = [];
    const liveAgent = new RelayAgent({
      send: (frame) => ws.send(frame, { binary: true }),
      connectTcp: () => {
        const socket = new FakeSocket();
        liveSockets.push(socket);
        return socket;
      },
    });
    ws.on("message", (data: Buffer) => liveAgent.handleFrame(new Uint8Array(data)));

    const received: { type: number; payload: string }[] = [];
    const gotData = new Promise<void>((resolve) => {
      hub.on("message", (data: Buffer) => {
        const frame = decodeRelayFrame(new Uint8Array(data));
        if (frame) {
          received.push({
            type: frame.type,
            payload: new TextDecoder().decode(frame.payload),
          });
          if (frame.type === RELAY_FRAME_DATA) resolve();
        }
      });
    });

    hub.send(encodeRelayFrame(RELAY_FRAME_OPEN, STREAM), { binary: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(liveSockets).toHaveLength(1);
    liveSockets[0]?.emitData(new TextEncoder().encode("banner\n"));
    await gotData;
    expect(received).toEqual([{ type: RELAY_FRAME_DATA, payload: "banner\n" }]);

    hub.send(encodeRelayFrame(RELAY_FRAME_CLOSE, STREAM), { binary: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(liveSockets[0]?.ended).toBe(true);
    ws.close();
  });
});
