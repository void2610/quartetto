import { beforeEach, describe, expect, it } from "vitest";
import type { Caps, HubFetch } from "../src/caps.js";
import {
  recordChatMessage,
  recordTurnComplete,
  recordTurnStart,
  recordTurnStepReply,
  takeFirstTurnConsoleContext,
} from "../src/console-sync.js";
import {
  CONSOLE_WAIT_RETRY_MS,
  consoleWaitLoop,
  consoleWaitOnce,
  humanEventText,
} from "../src/console-wait.js";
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
    const body = handler(call);
    return { ok: true, status: 200, text: JSON.stringify(body ?? {}) };
  }) as unknown as HubFetch;
  return { fetch, calls };
}

function resetState(): void {
  state.sessionId = "session-new";
  state.pendingConsoleReplyTo = null;
  state.turnStartedAt = null;
  state.turnCompletedAt = null;
  state.conductorWorking = false;
  state.consoleWaitStarted = false;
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
  it("伝言の投稿で待ちが解け、pick して控えに入れる。起こすのは 2 秒集めた後の送り出し", async () => {
    const { fetch, calls } = fakeFetch((call) => {
      if (call.url.includes("/v1/console/messages/wait")) return { items: [msg] };
      if (call.url.includes("/pick")) return { id: msg.id, picked_at: "2026-11-29T03:00:00.000Z" };
      return {};
    });
    const submitted: string[] = [];
    const caps = {
      fetch,
      promptSubmit: async (text: string) => {
        submitted.push(text);
      },
    } as unknown as Caps;
    const result = await consoleWaitOnce(caps, "https://hub.example");
    expect(result).toEqual({ received: 1, picked: 1 });
    expect(submitted).toEqual([]);
    expect(state.wakeQueue.items.map((e) => [e.category, e.text])).toEqual([
      ["human", "(con_0123456789abcdef) 様子を見て"],
    ]);
    const now = (state.wakeQueue.items[0]?.firstAt ?? 0) + HUMAN_GATHER_MS;
    await flushWake(caps, "https://hub.example", { now });
    expect(submitted).toEqual(["[qt-wake] #1 人間 1\n■ 人間\n- (con_0123456789abcdef) 様子を見て"]);
    // CM-02: curl は timeout_s + 10、process.run はそれより長い timeoutMs
    const waitCall = calls.find((c) => c.url.includes("/wait"));
    expect(waitCall?.url).toContain("timeout_s=55");
    expect(waitCall?.init?.maxTimeSeconds).toBe(65);
    expect(waitCall?.init?.timeoutMs).toBeGreaterThan(65_000);
    // CN-13: in_reply_to の控えが残る
    expect(state.pendingConsoleReplyTo).toBe(msg.id);
  });
  it("ターンの途中でも pick して控えに入れ、prompt.submit はしない (ツールの結果に載せる)", async () => {
    const { fetch } = fakeFetch((call) => {
      if (call.url.includes("/v1/console/messages/wait")) return { items: [msg] };
      if (call.url.includes("/pick")) return { id: msg.id };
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
    expect(await consoleWaitOnce(caps, "https://hub.example")).toEqual({ received: 1, picked: 1 });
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
      if (call.url.includes("/v1/console/messages/wait")) return { items: [withImage] };
      if (call.url.includes("/pick")) return { id: msg.id, picked_at: "2026-11-29T03:00:00.000Z" };
      if (call.url.includes("/v1/console/attachments/att_0123456789abcdef"))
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
    expect(await consoleWaitOnce(caps, "https://hub.example")).toEqual({ received: 1, picked: 1 });
    const path = "/home/test/.local/share/quartetto/attachments/att_0123456789abcdef.webp";
    expect(state.wakeQueue.items[0]?.text).toBe(
      `(con_0123456789abcdef) 様子を見て\n  添付画像:\n  - ${path}`,
    );
    const decode = runs.find((r) => r.argv[0] === "python3");
    expect(decode?.argv[3]).toBe(path);
    expect(decode?.stdin).toBe("AQIDBAU=");
  });
  it("pick に失敗した伝言は控えに入れない", async () => {
    const { fetch } = fakeFetch((call) => {
      if (call.url.includes("/v1/console/messages/wait")) return { items: [msg] };
      throw new Error("409 already picked");
    });
    const caps = { fetch, promptSubmit: async () => undefined } as unknown as Caps;
    const result = await consoleWaitOnce(caps, "https://hub.example");
    expect(result).toEqual({ received: 1, picked: 0 });
    expect(state.wakeQueue.items).toEqual([]);
  });
  it("失敗したら5秒あけてやり直す", async () => {
    let attempts = 0;
    const { fetch } = fakeFetch(() => {
      attempts += 1;
      if (attempts === 1) throw new Error("hub unreachable");
      return { items: [] };
    });
    const caps = { fetch, promptSubmit: async () => undefined } as unknown as Caps;
    const sleeps: number[] = [];
    await consoleWaitLoop(caps, "https://hub.example", {
      iterations: 2,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(attempts).toBe(2);
    expect(sleeps).toEqual([CONSOLE_WAIT_RETRY_MS]);
    expect(CONSOLE_WAIT_RETRY_MS).toBe(5_000);
  });
  it("待ちが一瞬で空のまま返ったら、間を置いてから呼び直す", async () => {
    let attempts = 0;
    const { fetch } = fakeFetch(() => {
      attempts += 1;
      return { items: [] };
    });
    const caps = { fetch, promptSubmit: async () => undefined } as unknown as Caps;
    const sleeps: number[] = [];
    let clock = 0;
    await consoleWaitLoop(caps, "https://hub.example", {
      iterations: 3,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([CONSOLE_WAIT_RETRY_MS, CONSOLE_WAIT_RETRY_MS]);
  });
  it("待ちが時間をかけて返ったら、間を置かずに次を待つ", async () => {
    let clock = 0;
    const { fetch } = fakeFetch(() => {
      clock += 55_000;
      return { items: [] };
    });
    const caps = { fetch, promptSubmit: async () => undefined } as unknown as Caps;
    const sleeps: number[] = [];
    await consoleWaitLoop(caps, "https://hub.example", {
      iterations: 3,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(sleeps).toEqual([]);
  });
  it("2回続けて失敗しても、sleep を挟んで3回目を試す", async () => {
    let attempts = 0;
    const { fetch } = fakeFetch(() => {
      attempts += 1;
      if (attempts <= 2) throw new Error("hub unreachable");
      return { items: [] };
    });
    const caps = { fetch, promptSubmit: async () => undefined } as unknown as Caps;
    const sleeps: number[] = [];
    await consoleWaitLoop(caps, "https://hub.example", {
      iterations: 3,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([CONSOLE_WAIT_RETRY_MS, CONSOLE_WAIT_RETRY_MS]);
  });
  it("sleep が例外を投げても、ループは止まらず次の待ち受けを試す", async () => {
    let attempts = 0;
    const { fetch } = fakeFetch(() => {
      attempts += 1;
      if (attempts === 1) throw new Error("hub unreachable");
      return { items: [] };
    });
    const caps = { fetch, promptSubmit: async () => undefined } as unknown as Caps;
    await expect(
      consoleWaitLoop(caps, "https://hub.example", {
        iterations: 2,
        sleep: async () => {
          throw new Error("clock unavailable");
        },
      }),
    ).resolves.toBeUndefined();
    expect(attempts).toBe(2);
  });
  it("既定の待ちは Caps.clockSleep ($.clock.sleep) を使う", async () => {
    let attempts = 0;
    const { fetch } = fakeFetch(() => {
      attempts += 1;
      if (attempts === 1) throw new Error("hub unreachable");
      return { items: [] };
    });
    const sleeps: number[] = [];
    const caps = {
      fetch,
      promptSubmit: async () => undefined,
      clockSleep: async (ms: number) => {
        sleeps.push(ms);
      },
    } as unknown as Caps;
    await consoleWaitLoop(caps, "https://hub.example", { iterations: 2 });
    expect(attempts).toBe(2);
    expect(sleeps).toEqual([CONSOLE_WAIT_RETRY_MS]);
  });
});

describe("返事の記録 (CN-13, CN-25) と様子 (CN-15)", () => {
  const creates = (calls: Call[]) =>
    calls.filter((c) => c.url.includes("/v1/console/replies") && !c.url.includes("/finalize"));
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
    const puts = calls.filter((c) => c.url.includes("/v1/console/conductor"));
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
    const puts = calls.filter((c) => c.url.includes("/v1/console/conductor"));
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
    expect(calls.filter((c) => c.url.includes("/v1/console/replies"))).toHaveLength(0);
  });
  it("turn.start で様子が working になり、サブエージェントではならない (CN-15)", async () => {
    const { fetch, calls } = fakeFetch(() => ({}));
    expect(await recordTurnStart(fetch, "https://hub.example", { agentId: "a" })).toBe(false);
    expect(
      await recordTurnStart(fetch, "https://hub.example", {
        now: new Date("2026-11-29T03:00:00.000Z"),
      }),
    ).toBe(true);
    const puts = calls.filter((c) => c.url.includes("/v1/console/conductor"));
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
    const posts = calls.filter((c) => c.url.includes("/v1/console/messages"));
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
