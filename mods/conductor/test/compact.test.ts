import { beforeEach, describe, expect, it } from "vitest";
import type { Caps, HubFetch, SessionCompactOutcome } from "../src/caps.js";
import {
  COMPACT_INSTRUCTIONS,
  COMPACT_MAX_ATTEMPTS,
  COMPACT_THRESHOLD_TOKENS,
  LATER_HEADING,
  laterLines,
  maybeCompact,
  onSessionCompacted,
  recordStepUsage,
} from "../src/compact.js";
import { state } from "../src/state.js";
import { emptyWakeQueue, enqueue, flushWake, resetBriefCache } from "../src/wake-queue.js";

const HUB = "http://hub.test";

interface World {
  caps: Caps;
  submitted: string[];
  commands: { command: string; args: string }[];
  compactCalls: string[];
}

function world(options: {
  tokens: number | null;
  compact?: (n: number) => Promise<SessionCompactOutcome>;
  commandError?: string;
}): World {
  const submitted: string[] = [];
  const commands: { command: string; args: string }[] = [];
  const compactCalls: string[] = [];
  const fetch = (async (url: string) => {
    let body: unknown = {};
    if (url.includes("/v1/leases")) {
      body = { items: [{ id: "lse_1", executor_id: "exe_1", task_id: "tsk_1" }] };
    } else if (url.includes("/v1/executors")) {
      body = { items: [{ id: "exe_1", name: "mac-a" }] };
    } else if (url.includes("/v1/tasks/tsk_1")) {
      body = { title: "トークン削減" };
    } else if (url.includes("/v1/summary")) {
      body = { agenda: { due: [{ content: "PR #1 を見る" }] } };
    }
    return { ok: true, status: 200, text: JSON.stringify(body) };
  }) as unknown as HubFetch;
  const caps = {
    fetch,
    processRun: async (argv: string[]) =>
      argv[0] === "printenv"
        ? { exitCode: 0, stdout: "/home/t\n", stderr: "" }
        : { exitCode: 0, stdout: "", stderr: "" },
    fsWrite: async () => undefined,
    fsRead: async () => {
      throw new Error("ENOENT");
    },
    promptSubmit: async (text: string) => {
      submitted.push(text);
      return { text };
    },
    commandRun: async (command: string, args: string) => {
      if (options.commandError) throw new Error(options.commandError);
      commands.push({ command, args });
      return {};
    },
    uiLog: async () => undefined,
    clockSleep: async () => undefined,
    sessionContextTokens: async () => options.tokens,
    sessionCompact: async (instructions: string) => {
      compactCalls.push(instructions);
      return options.compact
        ? options.compact(compactCalls.length)
        : { tokensAfter: 20_000, texts: ["要約"] };
    },
  } as unknown as Caps;
  return { caps, submitted, commands, compactCalls };
}

beforeEach(() => {
  state.wakeQueue = emptyWakeQueue();
  state.compacting = false;
  state.compactPromptSentAt = null;
  state.compactTokensBefore = null;
  state.lastInputTokens = null;
  state.compactNoticeReason = null;
  state.conductorWorking = false;
  state.lastToolCallAt = null;
  resetBriefCache();
});

describe("laterLines", () => {
  it("要約の「後でやること」の箇条書きを次の見出しまで取り出す", () => {
    const text = `経緯\n${LATER_HEADING}\n- PR #1 の CI を見る\n- 人間に返事する\n\n## ほか\n- 無関係`;
    expect(laterLines(["前", text])).toEqual(["- PR #1 の CI を見る", "- 人間に返事する"]);
  });

  it("見出しが無ければ空", () => {
    expect(laterLines(["要約だけ"])).toEqual([]);
  });
});

describe("maybeCompact", () => {
  it("閾値以下なら縮めない", async () => {
    const w = world({ tokens: COMPACT_THRESHOLD_TOKENS });
    expect(await maybeCompact(w.caps, HUB)).toEqual({
      compacted: false,
      reason: "below_threshold",
    });
    expect(w.compactCalls).toEqual([]);
    expect(w.submitted).toEqual([]);
  });

  it("測れなければ縮めず、お知らせを1回だけ出す (below_threshold とは別の理由)", async () => {
    const w = world({ tokens: null });
    expect(await maybeCompact(w.caps, HUB)).toEqual({ compacted: false, reason: "unmeasurable" });
    expect(await maybeCompact(w.caps, HUB)).toEqual({ compacted: false, reason: "unmeasurable" });
    expect(w.compactCalls).toEqual([]);
    expect(state.wakeQueue.items.filter((i) => i.kind === "compact")).toHaveLength(1);
  });

  it("context.tokens が空でも turn.step の usage が閾値を超えていれば縮める", async () => {
    const w = world({ tokens: null });
    recordStepUsage(undefined, {
      input_tokens: 10,
      cache_creation_input_tokens: 40_000,
      cache_read_input_tokens: 120_000,
    });
    expect(state.lastInputTokens).toBe(160_010);
    const r = await maybeCompact(w.caps, HUB);
    expect(r.compacted).toBe(true);
    expect(w.compactCalls).toHaveLength(1);
  });

  it("サブエージェントの usage は数えない", () => {
    recordStepUsage("agent_1", { input_tokens: 500_000 });
    expect(state.lastInputTokens).toBeNull();
    recordStepUsage(undefined, null);
    expect(state.lastInputTokens).toBeNull();
  });

  it("skip と失敗もお知らせに出し、同じ理由は繰り返さない", async () => {
    const w = world({ tokens: 200_000, compact: async () => ({ skip: "off", texts: [] }) });
    await maybeCompact(w.caps, HUB);
    await maybeCompact(w.caps, HUB);
    expect(state.wakeQueue.items.filter((i) => i.kind === "compact")).toHaveLength(1);
  });

  it("閾値を超えたら縮め、最初の発言に Hub の状態と後でやることを添える", async () => {
    const w = world({
      tokens: 420_000,
      compact: async () => ({
        tokensAfter: 30_000,
        texts: [`要約\n${LATER_HEADING}\n- PR #1 の CI を見る`],
      }),
    });
    const r = await maybeCompact(w.caps, HUB);
    expect(r).toEqual({ compacted: true, tokensBefore: 420_000, tokensAfter: 30_000 });
    expect(w.compactCalls).toEqual([COMPACT_INSTRUCTIONS]);
    expect(w.submitted).toHaveLength(1);
    const text = w.submitted[0] ?? "";
    expect(text).toContain("[qt-wake] #1 文脈の圧縮");
    expect(text).toContain("■ 文脈の圧縮");
    expect(text).toContain("420k→30k トークン");
    expect(text).toContain("縮める前に残した「後でやること」：");
    expect(text).toContain("  - PR #1 の CI を見る");
    expect(text).toContain("lease lse_1（mac-a）: トークン削減");
    expect(text).toContain("agenda: PR #1 を見る");
    expect(state.compacting).toBe(false);
  });

  it("ターンの中と言われて reject されたら間を置いてやり直す", async () => {
    const w = world({
      tokens: 200_000,
      compact: async (n) => {
        if (n < 3) throw new Error("a turn is running");
        return { texts: [] };
      },
    });
    expect((await maybeCompact(w.caps, HUB)).compacted).toBe(true);
    expect(w.compactCalls).toHaveLength(3);
  });

  it("やり直しても次のターンの中なら諦め、起こさずお知らせも出さない (そのターンの終わりにまた縮めに行く)", async () => {
    const w = world({
      tokens: 200_000,
      compact: async () => {
        throw new Error("a turn is running");
      },
    });
    const r = await maybeCompact(w.caps, HUB);
    expect(r).toEqual({ compacted: false, reason: "turn_running" });
    expect(w.compactCalls).toHaveLength(COMPACT_MAX_ATTEMPTS);
    expect(w.submitted).toEqual([]);
    expect(state.wakeQueue.items.filter((e) => e.kind === "compact")).toEqual([]);
    expect(state.compacting).toBe(false);
  });

  it("hook に止められたら起こさない", async () => {
    const w = world({ tokens: 200_000, compact: async () => ({ skip: "off", texts: [] }) });
    expect(await maybeCompact(w.caps, HUB)).toEqual({ compacted: false, reason: "skip: off" });
    expect(w.submitted).toEqual([]);
  });

  it("縮めている最中は起こす文を送らない", async () => {
    const w = world({ tokens: 0 });
    state.compacting = true;
    enqueue({ kind: "human", ref: "con_1", action: "message", category: "human", text: "hi" }, 0);
    expect(await flushWake(w.caps, HUB, { now: 10_000 })).toEqual({
      sent: false,
      reason: "compacting",
    });
    expect(w.submitted).toEqual([]);
  });
});

describe("headless のセッション", () => {
  const headless = async () => {
    throw new Error(
      "HooksError: $.session.compact: not available in a headless (-p / SDK) session yet",
    );
  };

  it("$.command.run で /compact を1回だけ走らせ、走り終わるまで二重に走らせない", async () => {
    const w = world({ tokens: 200_000, compact: headless });
    expect((await maybeCompact(w.caps, HUB)).compacted).toBe(false);
    await maybeCompact(w.caps, HUB);
    expect(w.commands).toEqual([{ command: "compact", args: COMPACT_INSTRUCTIONS }]);
    expect(w.submitted).toEqual([]);
    expect(w.compactCalls).toHaveLength(1);
  });

  it("command.run も断られたらお知らせが1回だけ出る", async () => {
    const w = world({ tokens: 200_000, compact: headless, commandError: "refused" });
    const first = await maybeCompact(w.caps, HUB);
    expect("reason" in first ? first.reason : "").toContain("refused");
    await maybeCompact(w.caps, HUB);
    const notices = state.wakeQueue.items.filter((i) => i.kind === "compact");
    expect(notices).toHaveLength(1);
    expect(notices[0]?.text).toContain("refused");
  });

  it("縮んだ後は session.compact のフックで起こしが1回出る", async () => {
    const w = world({ tokens: 200_000, compact: headless });
    await maybeCompact(w.caps, HUB);
    await onSessionCompacted(w.caps, HUB, {
      tokensAfter: 25_000,
      texts: [`要約\n${LATER_HEADING}\n- CI を見る`],
    });
    const items = state.wakeQueue.items.filter((i) => i.kind === "compact");
    expect(items).toHaveLength(1);
    expect(items[0]?.text).toContain("200k→25k");
    expect(items[0]?.text).toContain("  - CI を見る");
    expect(state.wakeQueue.fullBriefNext).toBe(true);
    // 走り終わったので、また縮められる
    await maybeCompact(w.caps, HUB);
    expect(w.commands).toHaveLength(2);
  });

  it("エンジンの自動の圧縮でも起こしが出る", async () => {
    const w = world({ tokens: 0 });
    await onSessionCompacted(w.caps, HUB, {
      tokensBefore: 300_000,
      tokensAfter: 20_000,
      texts: [],
    });
    expect(state.wakeQueue.items.filter((i) => i.kind === "compact")).toHaveLength(1);
  });

  it("止められたら起こさない", async () => {
    const w = world({ tokens: 0 });
    await onSessionCompacted(w.caps, HUB, { skip: "off", texts: [] });
    expect(state.wakeQueue.items.filter((i) => i.kind === "compact")).toHaveLength(0);
  });

  it("headless でないときは $.session.compact のまま、フックは重ねて起こさない", async () => {
    const w = world({
      tokens: 200_000,
      compact: async () => {
        await onSessionCompacted(w.caps, HUB, { texts: ["x"] });
        return { tokensAfter: 1_000, texts: [] };
      },
    });
    expect((await maybeCompact(w.caps, HUB)).compacted).toBe(true);
    expect(w.submitted.some((t) => t.startsWith("/compact"))).toBe(false);
    expect(w.submitted).toHaveLength(1);
  });
});
