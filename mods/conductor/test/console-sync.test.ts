import { beforeEach, describe, expect, it } from "vitest";
import type { Caps, ConsoleSocket, HubFetch } from "../src/caps.js";
import {
  recordChatMessage,
  recordTurnComplete,
  recordTurnStart,
  recordTurnStepReply,
  takeFirstTurnConsoleContext,
} from "../src/console-sync.js";
import {
  CONSOLE_SOCKET_PING_MS,
  CONSOLE_SOCKET_RETRY_MAX_MS,
  type ConsoleWaitLoopOptions,
  consoleSocketUrl,
  listen,
} from "../src/notification-socket.js";
import { receiveInbox } from "../src/session-inbox.js";
import { humanEventText } from "../src/session-message.js";
import { inboxPage } from "./inbox-fixture.js";

function listenForInbox(caps: Caps, hubUrl: string, options: ConsoleWaitLoopOptions) {
  return listen(caps, hubUrl, {
    ...options,
    url: consoleSocketUrl(hubUrl, "conductor/inbox"),
    receive: () => receiveInbox(caps, hubUrl),
  });
}
import { state } from "../src/state.js";
import {
  HUMAN_GATHER_MS,
  MID_TURN_WINDOW_MS,
  emptyWakeQueue,
  flushWake,
  isMidTurn,
  resetFlushTimer,
} from "../src/wake-queue.js";

interface Call {
  url: string;
  method: string;
  body: Record<string, unknown>;
  init?: { maxTimeSeconds?: number; timeoutMs?: number };
}

function fakeFetch(handler: (call: Call) => unknown): { fetch: HubFetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetch = (async (url: string, init?: { method?: string; body?: string }) => {
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      body: init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {},
      init: init as Call["init"],
    };
    calls.push(call);
    const raw = handler(call);
    const body = url.includes("/inbox/receive")
      ? inboxPage((raw as { items?: unknown[] })?.items ?? [], Number(call.body.after ?? 0))
      : raw;
    return { ok: true, status: 200, text: JSON.stringify(body ?? {}) };
  }) as unknown as HubFetch;
  return { fetch, calls };
}

function resetState(): void {
  state.sessionId = "session-new";
  state.inboxAfter = 0;
  state.inboxUntil = 0;
  state.pendingConsoleReplyTo = null;
  state.turnStartedAt = null;
  state.turnCompletedAt = null;
  state.conductorWorking = false;
  state.consoleContextCache = null;
  state.consoleContextInjected = false;
  state.lastToolCallAt = null;
  state.conductorUsageLimitUntil = null;
  state.wakeQueue = emptyWakeQueue();
  state.wakeQueue.fullBriefNext = false;
  resetFlushTimer();
}

beforeEach(resetState);

describe("待ち受け (CN-12)", () => {
  const msg = { id: "con_0123456789abcdef", action: "note", ref: null, text: "様子を見て" };
  it("発言はキューに入れ、集め終わってから会話に渡す", async () => {
    const { fetch, calls } = fakeFetch((call) => {
      if (call.url.includes("/inbox/receive")) return { items: [msg] };
      return {};
    });
    const submitted: string[] = [];
    const caps = {
      fetch,
      promptSubmit: async (text: string) => {
        submitted.push(text);
      },
    } as unknown as Caps;
    const result = await receiveInbox(caps, "https://hub.example");
    expect(result).toEqual([msg.id]);
    expect(submitted).toEqual([]);
    expect(state.wakeQueue.items.map((e) => [e.category, e.text])).toEqual([
      ["human", "(con_0123456789abcdef) 様子を見て"],
    ]);
    const now = (state.wakeQueue.items[0]?.firstAt ?? 0) + HUMAN_GATHER_MS;
    await flushWake(caps, "https://hub.example", { now });
    expect(submitted).toEqual(["[qt-wake] #1 人間 1\n■ 人間\n- (con_0123456789abcdef) 様子を見て"]);
    // 未読の取り込みは長い待ち受けではなく /inbox/receive の1回だけ
    const pendingCalls = calls.filter((c) => c.url.includes("/inbox/receive"));
    expect(pendingCalls).toHaveLength(1);
    expect(calls.some((c) => c.url.includes("/wait"))).toBe(false);
    // CN-13: in_reply_to の控えが残る
    expect(state.pendingConsoleReplyTo).toBe(msg.id);
  });
  it("ターンの途中でも pick して控えに入れ、prompt.submit はしない (ツールの結果に載せる)", async () => {
    const { fetch } = fakeFetch((call) => {
      if (call.url.includes("/inbox/receive")) return { items: [msg] };
      return {};
    });
    const submitted: string[] = [];
    const caps = {
      fetch,
      promptSubmit: async (text: string) => {
        submitted.push(text);
      },
    } as unknown as Caps;
    state.conductorWorking = true;
    state.lastToolCallAt = Date.now() - 60_000;
    expect(isMidTurn()).toBe(true);
    expect(await receiveInbox(caps, "https://hub.example")).toEqual([msg.id]);
    const r = await flushWake(caps, "https://hub.example", { now: Date.now() + HUMAN_GATHER_MS });
    expect(r.reason).toBe("mid_turn");
    expect(submitted).toEqual([]);
  });
  it("ターンの途中は最後のツール呼び出しでなくターンの開始と終わりで決める", () => {
    state.conductorWorking = true;
    state.turnStartedAt = new Date(Date.now() - 11 * 60_000).toISOString();
    state.lastToolCallAt = Date.now() - 11 * 60_000;
    expect(isMidTurn()).toBe(true);
    state.turnStartedAt = new Date(Date.now() - MID_TURN_WINDOW_MS - 1).toISOString();
    expect(isMidTurn()).toBe(false);
    state.conductorWorking = false;
    state.turnStartedAt = new Date().toISOString();
    expect(isMidTurn()).toBe(false);
  });
  it("「詳しく聞く」の note はカードの id と問いが入る", () => {
    const ask = {
      id: "con_fedcba9876543210",
      action: "note",
      ref: "agd_1111111111111111",
      text: "このカードについて詳しく教えてください：デプロイしてよいですか。",
    };
    expect(humanEventText(ask)).toBe(
      "(con_fedcba9876543210) agd_1111111111111111 このカードについて詳しく教えてください：デプロイしてよいですか。",
    );
  });
  it("CN-26: 添付は pick のあとに保存し、絶対パスを文に入れる", async () => {
    const withImage = {
      ...msg,
      attachments: [{ id: "att_0123456789abcdef", mime: "image/webp", size: 5 }],
    };
    const { fetch } = fakeFetch((call) => {
      if (call.url.includes("/inbox/receive")) return { items: [withImage] };
      if (call.url.includes("/v1/conductor/session/attachments/att_0123456789abcdef"))
        return { id: "att_0123456789abcdef", mime: "image/webp", size: 5, data_base64: "AQIDBAU=" };
      return {};
    });
    const runs: { argv: string[]; stdin?: string }[] = [];
    const caps = {
      fetch,
      promptSubmit: async () => undefined,
      processRun: async (argv: string[], init?: { stdin?: string }) => {
        runs.push({ argv, stdin: init?.stdin });
        if (argv[0] === "printenv") return { stdout: "/home/test\n", stderr: "", exitCode: 0 };
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    } as unknown as Caps;
    expect(await receiveInbox(caps, "https://hub.example")).toEqual([msg.id]);
    const path = "/home/test/.local/share/quartetto/attachments/att_0123456789abcdef.webp";
    expect(state.wakeQueue.items[0]?.text).toBe(
      `(con_0123456789abcdef) 様子を見て\n  添付画像:\n  - ${path}`,
    );
    const decode = runs.find((r) => r.argv[0] === "python3");
    expect(decode?.argv[3]).toBe(path);
    expect(decode?.stdin).toBe("AQIDBAU=");
  });
  it("担当を取得できなければ発言を取り込まない", async () => {
    const { fetch } = fakeFetch(() => {
      throw new Error("409 stale_base");
    });
    const caps = { fetch } as Caps;
    await expect(receiveInbox(caps, "https://hub.example")).rejects.toThrow();
    expect(state.wakeQueue.items).toEqual([]);
  });
  /** 長命の接続の代役。ping には pong を返し、指定回数で閉じる */
  class FakeSocket implements ConsoleSocket {
    private readonly listeners = new Map<string, ((event: { data?: unknown }) => void)[]>();
    pings = 0;
    closed = false;
    constructor(private readonly closeAfterPings = Number.POSITIVE_INFINITY) {}
    addEventListener(
      type: "open" | "message" | "close" | "error",
      listener: (event: { data?: unknown }) => void,
    ): void {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }
    emit(type: string, data?: unknown): void {
      for (const listener of this.listeners.get(type) ?? []) listener({ data });
    }
    send(data: string): void {
      if (data !== "ping") return;
      this.pings += 1;
      this.emit("message", "pong");
      if (this.pings >= this.closeAfterPings) this.emit("close");
    }
    close(): void {
      this.closed = true;
      this.emit("close");
    }
  }

  it("時間を進めて 55 秒を何度越えても、接続は1本のまま張り直されない", async () => {
    const { fetch, calls } = fakeFetch(() => ({ items: [] }));
    const caps = { fetch, promptSubmit: async () => undefined } as unknown as Caps;
    const sockets: FakeSocket[] = [];
    const sleeps: number[] = [];
    let clock = 0;
    await listenForInbox(caps, "https://hub.example", {
      iterations: 1,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      connect: (url, headers) => {
        expect(url).toBe("wss://hub.example/v1/conductor/inbox/socket");
        expect(headers).toEqual({});
        const socket = new FakeSocket(12);
        sockets.push(socket);
        queueMicrotask(() => socket.emit("open"));
        return socket;
      },
    });
    expect(consoleSocketUrl("http://hub.example/")).toBe(
      "ws://hub.example/v1/console/messages/socket",
    );
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.pings).toBe(12);
    expect(clock).toBeGreaterThanOrEqual(55_000 * 6);
    expect(sleeps.every((ms) => ms === CONSOLE_SOCKET_PING_MS)).toBe(true);
    // 未読の取り込みは接続直後の1回だけ (pong では取り直さない)
    expect(calls.filter((c) => c.url.includes("/inbox/receive"))).toHaveLength(1);
  });

  it("close と error の後は指数の待ちで張り直し、直後に未読を1回取る", async () => {
    const { fetch, calls } = fakeFetch(() => ({ items: [] }));
    let tokenSeq = 0;
    const caps = {
      fetch,
      promptSubmit: async () => undefined,
      hubToken: async () => `token-${++tokenSeq}`,
    } as unknown as Caps;
    const headersSeen: Record<string, string>[] = [];
    const endings = ["close", "error", "close", "close"];
    const backoffs: number[] = [];
    await listenForInbox(caps, "https://hub.example", {
      iterations: endings.length,
      sleep: async (ms) => {
        // ping の待ちは時間が進まないものとして止め、張り直しの待ちだけ記録する
        if (ms === CONSOLE_SOCKET_PING_MS) return new Promise<void>(() => undefined);
        backoffs.push(ms);
      },
      connect: (_url, headers) => {
        headersSeen.push(headers);
        const socket = new FakeSocket();
        const ending = endings[headersSeen.length - 1] as string;
        queueMicrotask(() => {
          socket.emit("open");
          socket.emit(ending);
          // error の後に close が来ても、張り直しは1回だけ
          if (ending === "error") socket.emit("close");
        });
        return socket;
      },
    });
    expect(backoffs).toEqual([1_000, 2_000, 4_000]);
    // 張り直すたびに今の認証で接続する
    expect(headersSeen).toEqual([
      { Authorization: "Bearer token-1" },
      { Authorization: "Bearer token-2" },
      { Authorization: "Bearer token-3" },
      { Authorization: "Bearer token-4" },
    ]);
    // 未読の取り込みは接続ごとに直後の1回ずつ
    expect(calls.filter((c) => c.url.includes("/inbox/receive"))).toHaveLength(endings.length);
    // 切れたことと張り直したことは Hub の記録に残る
    const eventTypes = calls.filter((c) => c.url.includes("/v1/events")).map((c) => c.body.type);
    expect(eventTypes).toContain("conductor.console_socket_disconnected");
    expect(eventTypes).toContain("conductor.console_socket_reconnected");
  });

  it("待機できないときはソケットを閉じ、即座に再接続し続けない", async () => {
    const { fetch } = fakeFetch(() => ({ items: [] }));
    const socket = new FakeSocket();
    let opened = 0;
    const options = {
      iterations: 3,
      connect: () => {
        opened++;
        return socket;
      },
    };
    const caps = { fetch } as Caps;
    await listenForInbox(caps, "https://hub.example", options);
    expect(opened).toBe(0);
    await listenForInbox(caps, "https://hub.example", {
      ...options,
      sleep: async () => {
        throw new Error("時計を利用できません");
      },
    });
    expect(opened).toBe(1);
    expect(socket.closed).toBe(true);
    expect(socket.pings).toBe(0);
  });

  it("張り直しの待ちは上限で止まる", async () => {
    const { fetch } = fakeFetch(() => ({ items: [] }));
    const caps = { fetch, promptSubmit: async () => undefined } as unknown as Caps;
    const backoffs: number[] = [];
    await listenForInbox(caps, "https://hub.example", {
      iterations: 9,
      sleep: async (ms) => {
        if (ms === CONSOLE_SOCKET_PING_MS) return new Promise<void>(() => undefined);
        backoffs.push(ms);
      },
      connect: () => {
        const socket = new FakeSocket();
        queueMicrotask(() => {
          socket.emit("open");
          socket.emit("close");
        });
        return socket;
      },
    });
    expect(backoffs).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
    expect(CONSOLE_SOCKET_RETRY_MAX_MS).toBe(60_000);
  });

  it("接続そのものに失敗しても指数の待ちで張り直し、未読は開いた直後だけ取る", async () => {
    const { fetch, calls } = fakeFetch(() => ({ items: [] }));
    const caps = { fetch, promptSubmit: async () => undefined } as unknown as Caps;
    const backoffs: number[] = [];
    let attempts = 0;
    await listenForInbox(caps, "https://hub.example", {
      iterations: 2,
      sleep: async (ms) => {
        if (ms === CONSOLE_SOCKET_PING_MS) return new Promise<void>(() => undefined);
        backoffs.push(ms);
      },
      connect: () => {
        attempts += 1;
        if (attempts === 1) throw new Error("connect failed");
        const socket = new FakeSocket();
        queueMicrotask(() => {
          socket.emit("open");
          socket.emit("close");
        });
        return socket;
      },
    });
    expect(backoffs).toEqual([1_000]);
    expect(calls.filter((c) => c.url.includes("/inbox/receive"))).toHaveLength(1);
  });

  it("知らせが届いたら接続を保ったまま未読の発言を受け取る", async () => {
    let pendingFetches = 0;
    const { fetch, calls } = fakeFetch((call) => {
      if (call.url.includes("/inbox/receive")) {
        pendingFetches += 1;
        return { items: pendingFetches === 1 ? [] : [msg] };
      }
      return {};
    });
    const caps = { fetch, promptSubmit: async () => undefined } as unknown as Caps;
    const socket = new FakeSocket();
    const loop = listenForInbox(caps, "https://hub.example", {
      iterations: 1,
      sleep: async (ms) => {
        if (ms === CONSOLE_SOCKET_PING_MS) return new Promise<void>(() => undefined);
      },
      connect: () => {
        queueMicrotask(() => socket.emit("open"));
        return socket;
      },
    });
    // 接続直後の未読の取り込みが終わるまで待つ
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pendingFetches).toBe(1);
    socket.emit("message", "notify");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pendingFetches).toBe(2);
    expect(state.wakeQueue.items.map((e) => e.text)).toEqual(["(con_0123456789abcdef) 様子を見て"]);
    expect(socket.closed).toBe(false);
    expect(calls.some((c) => c.url.includes("/wait"))).toBe(false);
    socket.emit("close");
    await loop;
  });
});

describe("返事の記録 (CN-13, CN-25) と様子 (CN-15)", () => {
  const creates = (calls: Call[]) =>
    calls.filter(
      (c) => c.url.includes("/v1/conductor/session/output") && !c.url.includes("/finalize"),
    );
  it("CN-25: turn.step の文がその都度記録され、同じ turn は Hub で追記される形で送る", async () => {
    state.pendingConsoleReplyTo = "con_0123456789abcdef";
    const { fetch, calls } = fakeFetch(() => ({}));
    expect(
      await recordTurnStepReply(fetch, "https://hub.example", {
        text: "まず様子を見ます",
        turnId: "turn-9",
      }),
    ).toBe(true);
    expect(
      await recordTurnStepReply(fetch, "https://hub.example", {
        text: "次に直します",
        turnId: "turn-9",
      }),
    ).toBe(true);
    const posts = creates(calls);
    expect(posts).toHaveLength(2);
    expect(posts[0]?.body).toEqual({
      text: "まず様子を見ます",
      in_reply_to: "con_0123456789abcdef",
      turn_id: "turn-9",
    });
    expect(posts[1]?.body.turn_id).toBe("turn-9");
    // 控えは complete まで残る
    expect(state.pendingConsoleReplyTo).toBe("con_0123456789abcdef");
  });
  it("CN-25: サブエージェントの文と空の文は記録しない", async () => {
    const { fetch, calls } = fakeFetch(() => ({}));
    expect(
      await recordTurnStepReply(fetch, "https://hub.example", {
        text: "サブの文",
        turnId: "turn-9",
        agentId: "agent-1",
      }),
    ).toBe(false);
    expect(
      await recordTurnStepReply(fetch, "https://hub.example", { text: "  ", turnId: "turn-9" }),
    ).toBe(false);
    expect(await recordTurnStepReply(fetch, "https://hub.example", { text: "turnId 無し" })).toBe(
      false,
    );
    expect(creates(calls)).toHaveLength(0);
  });
  it("CN-25: turn.complete は step で記録済みなら確定だけを行い、全文を送り直さない", async () => {
    state.pendingConsoleReplyTo = "con_0123456789abcdef";
    const { fetch, calls } = fakeFetch((call) =>
      call.url.includes("/finalize") ? { finalized: true } : {},
    );
    const recorded = await recordTurnComplete(fetch, "https://hub.example", {
      answer: "全文 (送り直さない)",
      turnId: "turn-9",
      now: new Date("2026-11-29T03:00:00.000Z"),
    });
    expect(recorded).toBe(true);
    expect(calls.filter((c) => c.url.includes("/finalize"))).toHaveLength(1);
    expect(creates(calls)).toHaveLength(0);
    expect(state.pendingConsoleReplyTo).toBeNull();
    const puts = calls.filter((c) => c.url.includes("/v1/conductor/session/state"));
    expect(puts.at(-1)?.body.state).toBe("idle");
    expect(puts.at(-1)?.body.turn_completed_at).toBe("2026-11-29T03:00:00.000Z");
    expect(puts.at(-1)?.body.session_id).toBe("session-new");
  });
  it("turn.complete で step の記録が無ければ返事が1件記録され、Console の伝言で起きたターンなら in_reply_to が付く", async () => {
    state.pendingConsoleReplyTo = "con_0123456789abcdef";
    const { fetch, calls } = fakeFetch((call) =>
      call.url.includes("/finalize") ? { finalized: false } : {},
    );
    const recorded = await recordTurnComplete(fetch, "https://hub.example", {
      answer: "原文のままの返事\n2行目",
      turnId: "turn-9",
      now: new Date("2026-11-29T03:00:00.000Z"),
    });
    expect(recorded).toBe(true);
    const replies = creates(calls);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.body).toEqual({
      text: "原文のままの返事\n2行目",
      in_reply_to: "con_0123456789abcdef",
      turn_id: "turn-9",
      finalized: true,
    });
    expect(state.pendingConsoleReplyTo).toBeNull();
    const puts = calls.filter((c) => c.url.includes("/v1/conductor/session/state"));
    expect(puts.at(-1)?.body.state).toBe("idle");
  });
  it("Console の伝言でないターンの返事は in_reply_to が null", async () => {
    const { fetch, calls } = fakeFetch((call) =>
      call.url.includes("/finalize") ? { finalized: false } : {},
    );
    await recordTurnComplete(fetch, "https://hub.example", { answer: "返事", turnId: "t" });
    const replies = creates(calls);
    expect(replies[0]?.body.in_reply_to).toBeNull();
  });
  it("サブエージェントのターンと空の answer は記録しない", async () => {
    const { fetch, calls } = fakeFetch(() => ({}));
    expect(
      await recordTurnComplete(fetch, "https://hub.example", {
        answer: "サブの返事",
        agentId: "agent-1",
      }),
    ).toBe(false);
    expect(await recordTurnComplete(fetch, "https://hub.example", { answer: "" })).toBe(false);
    expect(await recordTurnComplete(fetch, "https://hub.example", { answer: "  \n" })).toBe(false);
    expect(await recordTurnComplete(fetch, "https://hub.example", {})).toBe(false);
    expect(calls.filter((c) => c.url.includes("/v1/conductor/session/output"))).toHaveLength(0);
  });
  it("turn.start で様子が working になり、サブエージェントではならない (CN-15)", async () => {
    const { fetch, calls } = fakeFetch(() => ({}));
    expect(await recordTurnStart(fetch, "https://hub.example", { agentId: "a" })).toBe(false);
    expect(
      await recordTurnStart(fetch, "https://hub.example", {
        now: new Date("2026-11-29T03:00:00.000Z"),
      }),
    ).toBe(true);
    const puts = calls.filter((c) => c.url.includes("/v1/conductor/session/state"));
    expect(puts).toHaveLength(1);
    expect(puts[0]?.body.state).toBe("working");
    expect(puts[0]?.body.turn_started_at).toBe("2026-11-29T03:00:00.000Z");
    expect(puts[0]?.body.heartbeat_at).toBe("2026-11-29T03:00:00.000Z");
  });
});

describe("chat の発言の記録 (CN-16)", () => {
  it("source: chat で POST する", async () => {
    const { fetch, calls } = fakeFetch(() => ({}));
    expect(await recordChatMessage(fetch, "https://hub.example", "アプリからの指示")).toBe(true);
    const posts = calls.filter((c) => c.url.includes("/v1/conductor/session/input"));
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body).toEqual({ source: "chat", text: "アプリからの指示" });
  });
});

describe("最初のターンへの差し込み (CN-17)", () => {
  it("直近の会話と前のセッションが入り、返事は20行まで。差し込みは1回だけ", () => {
    const longReply = Array.from({ length: 25 }, (_, i) => `返事の行${i + 1}`).join("\n");
    state.consoleContextCache = {
      items: [
        {
          kind: "message",
          id: "con_0123456789abcdef",
          text: "前の伝言",
          created_at: "2026-11-29T01:00:00.000Z",
          action: "note",
          ref: null,
          picked_at: null,
          source: "chat",
        },
        {
          kind: "reply",
          id: "cor_0123456789abcdef",
          text: longReply,
          created_at: "2026-11-29T01:05:00.000Z",
          in_reply_to: null,
          turn_id: null,
        },
      ],
      previousSessionId: "session-old",
      fetched_at: "2026-11-29T02:00:00.000Z",
    };
    const text = takeFirstTurnConsoleContext();
    expect(text).toContain("前のセッション: session-old");
    expect(text).toContain("人間（アプリから）");
    expect(text).toContain("前の伝言");
    expect(text).toContain("返事の行20");
    expect(text).not.toContain("返事の行21");
    expect(takeFirstTurnConsoleContext()).toBeNull();
  });
});
