import { beforeEach, describe, expect, it } from "vitest";
import { briefLines } from "../src/brief.js";
import type { Caps, HubFetch } from "../src/caps.js";
import { deliverPendingConsoleMessages, withToolContext } from "../src/console-deliver.js";
import { checkUnansweredConsole, clearUnanswered } from "../src/console-reply-guard.js";
import { STALE_NOTICE_MS, noticeStaleHumans } from "../src/console-stale.js";
import { consoleWaitOnce } from "../src/console-wait.js";
import { receiveInbox } from "../src/session-inbox.js";
import { state } from "../src/state.js";
import {
  ATTENTION_GATHER_MS,
  HUMAN_GATHER_MS,
  INFO_STALE_MS,
  WAKE_MAX_ATTEMPTS,
  WAKE_MIN_INTERVAL_MS,
  WAKE_QUEUE_FILE,
  WAKE_REDELIVER_MS,
  carryHumanForToolContext,
  confirmByReply,
  confirmWake,
  emptyWakeQueue,
  enqueue,
  flushWake,
  nextFlushAt,
  persistWakeQueue,
  registerRestartRefresher,
  resetBriefCache,
  resetFlushTimer,
  restoreWakeQueue,
  wakeMarker,
} from "../src/wake-queue.js";

const HUB = "http://hub.test";
const T0 = Date.parse("2026-12-02T03:00:00Z");

interface World {
  caps: Caps;
  submitted: string[];
  asUser: string[];
  posted: { url: string; body: Record<string, unknown> }[];
  runs: string[][];
  files: Record<string, string>;
  pending: { id: string; action: string; ref: string | null; text: string | null }[];
  setRecent: (rows: { role: string; text: string }[]) => void;
  setDrop: (drop: string | null) => void;
}

function world(options: { recent?: boolean; openLeases?: string[] } = {}): World {
  const submitted: string[] = [];
  const asUser: string[] = [];
  const posted: { url: string; body: Record<string, unknown> }[] = [];
  const runs: string[][] = [];
  const files: Record<string, string> = {};
  const picked = new Set<string>();
  const pending: World["pending"] = [];
  let recent: { role: string; text: string }[] = [];
  let drop: string | null = null;
  const fetch = (async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    if (method === "POST") {
      posted.push({ url, body: JSON.parse(init?.body ?? "{}") as Record<string, unknown> });
    }
    let body: unknown = {};
    if (method === "GET" && url.includes("/v1/console/messages")) {
      body = { items: pending.filter((m) => !picked.has(m.id)) };
    } else if (method === "GET" && url.includes("/v1/leases") && options.openLeases) {
      body = { items: options.openLeases.map((id) => ({ id })) };
    } else if (method === "POST" && url.includes("/pick")) {
      const id = url.split("/v1/console/messages/")[1]?.split("/")[0] ?? "";
      if (picked.has(id)) return { ok: false, status: 409, text: "{}" };
      picked.add(id);
      body = { ok: true };
    }
    return { ok: true, status: 200, text: JSON.stringify(body) };
  }) as unknown as HubFetch;
  const caps = {
    fetch,
    processRun: async (argv: string[]) => {
      runs.push(argv);
      if (argv[0] === "printenv") return { exitCode: 0, stdout: "/home/t\n", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    fsWrite: async (path: string, text: string) => {
      files[path] = text;
    },
    fsRead: async (path: string) => {
      const v = files[path];
      if (v === undefined) throw new Error("ENOENT");
      return v;
    },
    promptSubmit: async (text: string) => {
      submitted.push(text);
      return drop ? { drop } : { text };
    },
    promptSubmitAsUser: async (text: string) => {
      asUser.push(text);
      return { text };
    },
    ...(options.recent === false ? {} : { recentMessages: async () => recent }),
  } as unknown as Caps;
  return {
    caps,
    submitted,
    asUser,
    posted,
    runs,
    files,
    pending,
    setRecent: (rows) => {
      recent = rows;
    },
    setDrop: (d) => {
      drop = d;
    },
  };
}

/** 送った文の目印が会話に出た (Conductor が読んだ) ことにする */
function seeMarker(w: World, text: string): void {
  w.setRecent([{ role: "user", text }]);
}

function workerFinished(lease: string, at: number): void {
  state.execStatusCache = { ...state.execStatusCache, [lease]: { state: "finished" } };
  enqueue(
    {
      kind: "worker",
      ref: lease,
      action: "finished",
      category: "attention",
      text: `${lease} finished`,
      replaceRef: true,
      recheck: { check: "worker-state", refs: [lease], state: "finished" },
    },
    at,
  );
}

beforeEach(() => {
  state.wakeQueue = emptyWakeQueue();
  state.wakeQueue.fullBriefNext = false;
  state.execStatusCache = {};
  state.leaseEpoch = {};
  state.leaseMotion = {};
  state.conductorWorking = false;
  state.lastToolCallAt = null;
  state.conductorUsageLimitUntil = null;
  state.pendingConsoleReplyTo = null;
  state.staleNoticed = [];
  clearUnanswered();
  resetBriefCache();
  resetFlushTimer();
  registerRestartRefresher(null);
});

it("受信担当の期限切れ後は全ページと照合し、他の端末で確認済みの通知を外す", async () => {
  const { caps } = world();
  const previous = {
    sessionId: state.sessionId,
    inboxAfter: state.inboxAfter,
    inboxUntil: state.inboxUntil,
  };
  const calls: number[] = [];
  try {
    state.sessionId = "session";
    state.inboxAfter = 3;
    state.inboxUntil = 0;
    const event = {
      kind: "worker",
      action: "done",
      text: "報告",
      category: "attention" as const,
      firstAt: 1,
      lastAt: 2,
      count: 4,
    };
    enqueue({ ...event, ref: "old", receipt: 1 });
    enqueue({ ...event, ref: "new", receipt: 3 });
    const fetch: HubFetch = async (_url, init) => {
      const { after } = JSON.parse(String(init?.body));
      calls.push(after ?? 0);
      const items = after
        ? [{ seq: 3, notice: { ...event, ref: "new" } }]
        : [{ seq: 2, notice: { ...event, ref: "other" } }];
      return { ok: true, status: 200, text: JSON.stringify({ items, more: !after }) };
    };
    await receiveInbox({ ...caps, fetch }, HUB);
    expect(calls).toEqual([0, 2]);
    expect(state.wakeQueue.items.map((e) => e.ref).sort()).toEqual(["new", "other"]);
    expect(state.wakeQueue.items.find((e) => e.ref === "other")).toMatchObject({
      count: 4,
      firstAt: 1,
      lastAt: 2,
    });
  } finally {
    Object.assign(state, previous);
  }
});

describe("間隔の内に見つけた理由を捨てない", () => {
  it("2つの Worker が2分違いで finished になっても、2つ目は次の起こしに入る", async () => {
    const w = world();
    workerFinished("lse_a", T0);
    const first = await flushWake(w.caps, HUB, { now: T0 + ATTENTION_GATHER_MS });
    expect(first.sent).toBe(true);
    seeMarker(w, first.text ?? "");
    // 2分後に2つ目。前の起こしから 5 分たつまでは送らず集め続ける
    workerFinished("lse_b", T0 + 2 * 60_000);
    expect((await flushWake(w.caps, HUB, { now: T0 + 3 * 60_000 })).sent).toBe(false);
    expect(nextFlushAt(T0 + 3 * 60_000)).toBe(T0 + ATTENTION_GATHER_MS + WAKE_MIN_INTERVAL_MS);
    const second = await flushWake(w.caps, HUB, {
      now: T0 + ATTENTION_GATHER_MS + WAKE_MIN_INTERVAL_MS,
    });
    expect(second.sent).toBe(true);
    expect(second.text).toContain("lse_b finished");
    expect(w.submitted).toHaveLength(2);
  });

  it("要対応は最初の出来事から 30 秒集め、その間の出来事を同じ1回に入れる", async () => {
    const w = world();
    workerFinished("lse_a", T0);
    expect((await flushWake(w.caps, HUB, { now: T0 + 10_000 })).sent).toBe(false);
    workerFinished("lse_b", T0 + 20_000);
    const r = await flushWake(w.caps, HUB, { now: T0 + ATTENTION_GATHER_MS });
    expect(r.text).toMatch(
      /^\[qt-wake\] #1 Worker 2\n■ Worker\n- lse_a finished\n- lse_b finished$/,
    );
  });
});

describe("発言の連打を1回にまとめる", () => {
  it("待ち受けに 3 件届いても prompt.submit は1回で、3件とも同じ文に入る", async () => {
    const w = world();
    for (const n of [1, 2, 3]) {
      w.pending.push({ id: `con_${n}`, action: "note", ref: null, text: `発言${n}` });
    }
    const caps = {
      ...w.caps,
      fetch: (async (url: string, init?: { method?: string; body?: string }) =>
        url.includes("pending=1")
          ? { ok: true, status: 200, text: JSON.stringify({ items: w.pending }) }
          : (w.caps.fetch as unknown as (u: string, i?: unknown) => Promise<unknown>)(
              url,
              init,
            )) as unknown as HubFetch,
    } as Caps;
    const got = await consoleWaitOnce(caps, HUB);
    expect(got).toEqual({ received: 3, picked: 3 });
    expect(w.submitted).toEqual([]);
    const now = Date.now() + HUMAN_GATHER_MS;
    const r = await flushWake(caps, HUB, { now });
    expect(r.sent).toBe(true);
    expect(w.submitted).toHaveLength(1);
    expect(w.submitted[0]).toBe(
      `${wakeMarker(1)}人間 3\n■ 人間\n- (con_1) 発言1\n- (con_2) 発言2\n- (con_3) 発言3`,
    );
    expect(state.pendingConsoleReplyTo).toBe("con_3");
  });

  it("人間の発言は集め時間で送り、控えにある要対応とお知らせも同じ1回に入れる", async () => {
    const w = world();
    workerFinished("lse_a", T0);
    enqueue(
      { kind: "repo", ref: "o/r", action: "changed", category: "info", text: "o/r に変化" },
      T0,
    );
    enqueue(
      {
        kind: "human",
        ref: "con_9",
        action: "note",
        category: "human",
        text: "(con_9) 進み具合は？",
        messageId: "con_9",
      },
      T0 + 1_000,
    );
    expect((await flushWake(w.caps, HUB, { now: T0 + 2_000 })).sent).toBe(false);
    const r = await flushWake(w.caps, HUB, { now: T0 + 1_000 + HUMAN_GATHER_MS });
    expect(r.text).toBe(
      [
        "[qt-wake] #1 人間 1・Worker 1",
        "■ 人間",
        "- (con_9) 進み具合は？",
        "■ Worker",
        "- lse_a finished",
        "■ お知らせ",
        "- o/r に変化",
      ].join("\n"),
    );
  });
});

describe("go の連打を1件にする", () => {
  it("同じ ref への同じ action は1件にまとめ、すべての発言を delivered にする", async () => {
    const w = world();
    for (const n of [1, 2, 3]) {
      enqueue(
        {
          kind: "human",
          ref: "dec_9",
          action: "go",
          category: "human",
          text: `(con_${n}) go dec_9`,
          messageId: `con_${n}`,
        },
        T0 + n * 1_000,
      );
    }
    enqueue(
      {
        kind: "human",
        ref: "con_4",
        action: "note",
        category: "human",
        text: "(con_4) 続き",
        messageId: "con_4",
      },
      T0 + 4_000,
    );
    const r = await flushWake(w.caps, HUB, { now: T0 + 1_000 + HUMAN_GATHER_MS });
    expect(r.text).toBe(
      `${wakeMarker(1)}人間 2\n■ 人間\n- (con_3) go dec_9（3回）\n- (con_4) 続き`,
    );
    expect(w.submitted).toHaveLength(1);
    await confirmByReply(w.caps, HUB, ["con_3"]);
    const delivered = w.posted.filter((p) => p.url.endsWith("/delivered")).map((p) => p.url);
    expect(delivered.map((u) => u.split("/").slice(-2)[0]).sort()).toEqual([
      "con_1",
      "con_2",
      "con_3",
      "con_4",
    ]);
  });
});

describe("ターンの途中に起こしをためない", () => {
  it("ターンの途中に Worker が finished になっても送らず、ターンが終わってから1回送る", async () => {
    const w = world();
    state.conductorWorking = true;
    state.lastToolCallAt = T0;
    workerFinished("lse_a", T0);
    expect((await flushWake(w.caps, HUB, { now: T0 + 60_000 })).reason).toBe("mid_turn");
    expect(w.submitted).toEqual([]);
    state.conductorWorking = false;
    const r = await flushWake(w.caps, HUB, { now: T0 + 90_000, trigger: "turn_complete" });
    expect(r.sent).toBe(true);
    expect(w.submitted).toHaveLength(1);
  });

  it("ターンの途中の人間の発言はツールの結果に「人間」だけの節で載せ、目印が出るまで載せ直す", async () => {
    const w = world();
    state.conductorWorking = true;
    state.lastToolCallAt = Date.now();
    workerFinished("lse_a", Date.now());
    w.pending.push({ id: "con_1", action: "note", ref: null, text: "止めて" });
    const first = await deliverPendingConsoleMessages(w.caps, HUB);
    expect(first.picked).toEqual(["con_1"]);
    expect(first.appended[0]).toMatch(/^\[qt-wake\] #1 人間 1\n■ 人間\n- \(con_1\) 止めて$/);
    expect(first.appended[0]).not.toContain("lse_a");
    // 並べた道具の context が捨てられても、次の結果にも載る
    const second = await deliverPendingConsoleMessages(w.caps, HUB);
    expect(second.picked).toEqual([]);
    expect(
      withToolContext({ result: "x" } as { result: string; context?: string[] }, second.appended)
        .context?.[0],
    ).toContain("con_1");
    // 返事の前に2つ目のツールを呼ぶとガードが止める
    expect(checkUnansweredConsole("Bash")).toBeNull();
    expect(checkUnansweredConsole("Bash")?.deny).toContain("con_1");
    // 会話に目印が出たら控えから消え、delivered を記録する。要対応は残す
    seeMarker(w, second.appended[0] ?? "");
    const third = await deliverPendingConsoleMessages(w.caps, HUB);
    expect(third.appended).toEqual([]);
    expect(w.posted.some((p) => p.url.endsWith("/v1/console/messages/con_1/delivered"))).toBe(true);
    expect(state.wakeQueue.items.map((e) => e.key)).toEqual(["worker:lse_a:finished"]);
    expect(w.submitted).toEqual([]);
  });

  it("返事を書いたら、載せた発言は届いたとみなす (confirmByReply)", async () => {
    const w = world();
    state.conductorWorking = true;
    state.lastToolCallAt = Date.now();
    w.pending.push({ id: "con_1", action: "note", ref: null, text: "x" });
    await deliverPendingConsoleMessages(w.caps, HUB);
    expect(await confirmByReply(w.caps, HUB, ["con_1"])).toBe(1);
    expect(state.wakeQueue.items).toEqual([]);
    expect(w.posted.some((p) => p.url.endsWith("/con_1/delivered"))).toBe(true);
  });
});

describe("ターンが長引いても人間の発言を届ける", () => {
  it("拒否の結果 (verify の失敗など) にも発言を載せ、載せた発言は二重に pick しない", async () => {
    const w = world();
    state.conductorWorking = true;
    state.lastToolCallAt = Date.now();
    w.pending.push({ id: "con_1", action: "note", ref: null, text: "止めて" });
    const d = await deliverPendingConsoleMessages(w.caps, HUB);
    const denied = withToolContext({ deny: "verify が落ちた" }, d.appended);
    expect(denied.deny).toContain("verify が落ちた");
    expect(denied.deny).toContain("(con_1) 止めて");
    const again = await deliverPendingConsoleMessages(w.caps, HUB);
    expect(again.picked).toEqual([]);
    expect(w.posted.filter((p) => p.url.endsWith("/con_1/pick"))).toHaveLength(1);
  });

  it("5分届かないままなら、作業中の間だけ Console に1回出す", async () => {
    const w = world();
    state.conductorWorking = true;
    state.lastToolCallAt = T0;
    w.pending.push({ id: "con_1", action: "note", ref: null, text: "x" });
    await consoleWaitOnce(w.caps, HUB);
    const replies = () => w.posted.filter((p) => p.url.endsWith("/v1/conductor/session/output"));
    expect(await noticeStaleHumans(w.caps, HUB, Date.now() + STALE_NOTICE_MS - 1000)).toBe(false);
    expect(replies()).toHaveLength(0);
    expect(await noticeStaleHumans(w.caps, HUB, Date.now() + STALE_NOTICE_MS + 1000)).toBe(true);
    expect(String(replies()[0]?.body.text)).toContain("作業中");
    expect(await noticeStaleHumans(w.caps, HUB, Date.now() + STALE_NOTICE_MS + 2000)).toBe(false);
    expect(replies()).toHaveLength(1);
  });

  it("Conductor が待機中なら出さない", async () => {
    const w = world();
    w.pending.push({ id: "con_1", action: "note", ref: null, text: "x" });
    await consoleWaitOnce(w.caps, HUB);
    state.conductorWorking = false;
    expect(await noticeStaleHumans(w.caps, HUB, Date.now() + STALE_NOTICE_MS + 1000)).toBe(false);
  });
});

describe("送りかけは1つだけ", () => {
  it("目印が会話に出るまで次の prompt.submit をせず、その間の出来事は次の1回にまとまる", async () => {
    const w = world();
    workerFinished("lse_a", T0);
    const first = await flushWake(w.caps, HUB, { now: T0 + ATTENTION_GATHER_MS });
    enqueue(
      {
        kind: "human",
        ref: "con_1",
        action: "note",
        category: "human",
        text: "(con_1) a",
        messageId: "con_1",
      },
      T0 + 40_000,
    );
    enqueue(
      {
        kind: "human",
        ref: "con_2",
        action: "note",
        category: "human",
        text: "(con_2) b",
        messageId: "con_2",
      },
      T0 + 41_000,
    );
    expect((await flushWake(w.caps, HUB, { now: T0 + 50_000 })).reason).toBe("inflight");
    seeMarker(w, first.text ?? "");
    const second = await flushWake(w.caps, HUB, { now: T0 + 51_000 });
    expect(second.text).toContain("人間 2");
    expect(w.submitted).toHaveLength(2);
    expect(w.posted.filter((p) => p.url.endsWith("/delivered"))).toHaveLength(0);
    seeMarker(w, second.text ?? "");
    await flushWake(w.caps, HUB, { now: T0 + 52_000 });
    expect(w.posted.filter((p) => p.url.endsWith("/delivered"))).toHaveLength(2);
  });

  it("目印が 60 秒出なければ同じ連番で送り直し、5 回で諦めて失敗を記録する", async () => {
    const w = world();
    enqueue(
      {
        kind: "human",
        ref: "con_1",
        action: "note",
        category: "human",
        text: "(con_1) a",
        messageId: "con_1",
      },
      T0,
    );
    const first = await flushWake(w.caps, HUB, { now: T0 + HUMAN_GATHER_MS });
    let t = T0 + HUMAN_GATHER_MS;
    for (let i = 1; i < WAKE_MAX_ATTEMPTS; i++) {
      t += WAKE_REDELIVER_MS;
      await flushWake(w.caps, HUB, { now: t });
    }
    expect(w.submitted).toHaveLength(WAKE_MAX_ATTEMPTS);
    expect(new Set(w.submitted)).toEqual(new Set([first.text]));
    t += WAKE_REDELIVER_MS;
    await flushWake(w.caps, HUB, { now: t });
    expect(state.wakeQueue.inflight).toBeNull();
    expect(w.posted.some((p) => p.url.endsWith("/con_1/delivery-failed"))).toBe(true);
    expect(w.posted.find((p) => p.body.type === "console.delivery_failed")?.body.payload).toEqual({
      seq: 1,
      attempts: WAKE_MAX_ATTEMPTS,
      message_ids: ["con_1"],
    });
  });

  it("目印を確かめられない環境では送りかけを持たず、送った時点で delivered にする", async () => {
    const w = world({ recent: false });
    enqueue(
      {
        kind: "human",
        ref: "con_1",
        action: "note",
        category: "human",
        text: "(con_1) a",
        messageId: "con_1",
      },
      T0,
    );
    await flushWake(w.caps, HUB, { now: T0 + HUMAN_GATHER_MS });
    expect(state.wakeQueue.inflight).toBeNull();
    expect(w.posted.some((p) => p.url.endsWith("/con_1/delivered"))).toBe(true);
  });
});

describe("Conductor が動けないとき", () => {
  it("使用量の上限の間は送らず、明けたら控えの全部を1回で送る", async () => {
    const w = world();
    state.conductorUsageLimitUntil = new Date(T0 + 3_600_000).toISOString();
    workerFinished("lse_a", T0);
    enqueue(
      {
        kind: "human",
        ref: "con_1",
        action: "note",
        category: "human",
        text: "(con_1) a",
        messageId: "con_1",
      },
      T0,
    );
    expect((await flushWake(w.caps, HUB, { now: T0 + 60_000 })).reason).toBe("usage_limited");
    state.conductorUsageLimitUntil = null;
    const r = await flushWake(w.caps, HUB, { now: T0 + 3_700_000 });
    expect(r.text?.split("\n")[0]).toBe("[qt-wake] #1 人間 1・Worker 1（上限の間にたまった分）");
  });

  it("人間がアプリで止めたら、要対応は送らずに残し、人間の発言が来たら asUser で一緒に送る", async () => {
    const w = world();
    w.setDrop("session stopped by user");
    workerFinished("lse_a", T0);
    expect((await flushWake(w.caps, HUB, { now: T0 + ATTENTION_GATHER_MS })).reason).toBe(
      "stopped",
    );
    expect(nextFlushAt(T0 + 10 * 60_000)).toBeNull();
    enqueue(
      {
        kind: "human",
        ref: "con_1",
        action: "note",
        category: "human",
        text: "(con_1) a",
        messageId: "con_1",
      },
      T0 + 10 * 60_000,
    );
    const r = await flushWake(w.caps, HUB, { now: T0 + 10 * 60_000 + HUMAN_GATHER_MS });
    expect(r.sent).toBe(true);
    expect(w.asUser).toHaveLength(1);
    expect(w.asUser[0]).toContain("lse_a finished");
    expect(w.asUser[0]).toContain("(con_1) a");
  });
});

describe("出来事のまとめ方", () => {
  it("同じ鍵は1件にして数を出し、同じ ref で action が変わったら新しい方だけ残す", async () => {
    const w = world();
    for (const n of [0, 1, 2]) {
      enqueue(
        { kind: "rule", ref: "agd_1", action: "open", category: "attention", text: "訂正 agd_1" },
        T0 + n,
      );
    }
    state.execStatusCache = { lse_a: { state: "finished" } };
    enqueue(
      {
        kind: "worker",
        ref: "lse_a",
        action: "needs_input",
        category: "attention",
        text: "lse_a needs_input",
        replaceRef: true,
      },
      T0,
    );
    workerFinished("lse_a", T0 + 5);
    const r = await flushWake(w.caps, HUB, { now: T0 + ATTENTION_GATHER_MS });
    expect(r.text).toContain("- 訂正 agd_1（3回）");
    expect(r.text).toContain("- lse_a finished");
    expect(r.text).not.toContain("needs_input");
  });

  it("送る前に確かめ直し、もう成り立たない要対応はお知らせへ落とす (お知らせだけなら送らない)", async () => {
    const w = world();
    enqueue(
      {
        kind: "worker",
        ref: "lse_a",
        action: "needs_input",
        category: "attention",
        text: "lse_a needs_input",
        recheck: { check: "worker-state", refs: ["lse_a"], state: "needs_input" },
      },
      T0,
    );
    state.execStatusCache = { lse_a: { state: "working" } };
    const r = await flushWake(w.caps, HUB, { now: T0 + ATTENTION_GATHER_MS });
    expect(r).toEqual({ sent: false, reason: "only_info" });
    expect(state.wakeQueue.items[0]?.category).toBe("info");
  });

  it("Worker の状態の起こしは、届ける前に lease が閉じていれば出さない", async () => {
    const w = world({ openLeases: ["lse_b"] });
    for (const lease of ["lse_a", "lse_b"]) {
      enqueue(
        {
          kind: "worker",
          ref: lease,
          action: "finished",
          category: "attention",
          text: `${lease} finished`,
          recheck: { check: "worker-state", refs: [lease], state: "finished" },
        },
        T0,
      );
    }
    state.execStatusCache = { lse_a: { state: "finished" }, lse_b: { state: "finished" } };
    const r = await flushWake(w.caps, HUB, { now: T0 + ATTENTION_GATHER_MS });
    expect(r.text).toContain("- lse_b finished");
    expect(r.text).not.toContain("lse_a");
  });

  it("止まりの起こしは、控えに入れた後に Worker が動いていれば出さず、動いていなければ出す", async () => {
    const w = world();
    const still = (lease: string, since: string) =>
      enqueue(
        {
          kind: "worker",
          ref: `${lease}#still`,
          action: "still",
          category: "attention",
          text: `${lease} still`,
          recheck: { check: "lease-still", refs: [lease], state: since },
        },
        T0,
      );
    const since = new Date(T0 - 10 * 60_000).toISOString();
    still("lse_a", since);
    still("lse_b", since);
    state.leaseMotion = {
      lse_a: { key: "running", since: new Date(T0 + 1000).toISOString() },
      lse_b: { key: "needs_input", since },
    };
    const r = await flushWake(w.caps, HUB, { now: T0 + ATTENTION_GATHER_MS });
    expect(r.text).toContain("- lse_b still");
    expect(r.text).not.toContain("lse_a");
  });

  it("2 時間より前のお知らせは本文を出さず数だけにする", async () => {
    const w = world();
    enqueue({ kind: "repo", ref: "old", action: "c", category: "info", text: "古い" }, T0);
    workerFinished("lse_a", T0 + INFO_STALE_MS);
    const r = await flushWake(w.caps, HUB, { now: T0 + INFO_STALE_MS + ATTENTION_GATHER_MS });
    expect(r.text).toContain("■ お知らせ\n- ほか 1 件");
    expect(r.text).not.toContain("古い");
  });

  it("別の Hub のキューを復元せず、通知の履歴も別の場所に書く", async () => {
    const w = world();
    const old = state.runtimeDir;
    try {
      state.runtimeDir = "/home/t/new profile/runtime";
      workerFinished("lse_a", T0);
      await flushWake(w.caps, HUB, { now: T0 + ATTENTION_GATHER_MS });
      await persistWakeQueue(w.caps);
      expect(w.files["/home/t/new profile/runtime/wake-queue.json"]).toContain("lse_a");
      expect(w.runs.find((r) => r[0] === "sh" && (r[2] ?? "").includes("wake.log"))?.[5]).toBe(
        state.runtimeDir,
      );
      state.wakeQueue = emptyWakeQueue();
      state.runtimeDir = "/home/t/other/runtime";
      expect(await restoreWakeQueue(w.caps)).toBe(0);
    } finally {
      state.runtimeDir = old;
    }
  });
  it("鍵は控えと一緒に残り、起動し直しても同じ出来事で二度起こさない", async () => {
    const w = world();
    expect(
      enqueue(
        {
          kind: "rule",
          ref: "agd_1",
          action: "open",
          category: "attention",
          text: "x",
          dedupe: "rule:agd_1",
        },
        T0,
      ),
    ).toBe(true);
    const r = await flushWake(w.caps, HUB, { now: T0 + ATTENTION_GATHER_MS });
    expect(r.sent).toBe(true);
    expect(w.files[`/home/t/.local/share/quartetto/${WAKE_QUEUE_FILE}`]).toContain("rule:agd_1");
    // 起動し直し: メモリは空になり、ファイルから読み戻す。送りかけは控えへ戻る
    state.wakeQueue = emptyWakeQueue();
    expect(await restoreWakeQueue(w.caps)).toBe(1);
    expect(state.wakeQueue.seq).toBe(1);
    expect(state.wakeQueue.fullBriefNext).toBe(true);
    expect(
      enqueue(
        {
          kind: "rule",
          ref: "agd_1",
          action: "open",
          category: "attention",
          text: "x",
          dedupe: "rule:agd_1",
        },
        T0,
      ),
    ).toBe(false);
  });
});

describe("控えの復元で同じ起こしを重ねない", () => {
  const ev = (text: string, lastAt: number) => ({
    key: "worker:lse_a:finished",
    kind: "worker",
    ref: "lse_a",
    action: "finished",
    category: "attention" as const,
    text,
    count: 1,
    firstAt: T0,
    lastAt,
  });

  it("送りかけ・控え・現在の控えに同じ key があっても1件に統合し、二度読んでも増えない", async () => {
    const w = world();
    w.files[`/home/t/.local/share/quartetto/${WAKE_QUEUE_FILE}`] = JSON.stringify({
      items: [ev("saved", T0 + 1)],
      inflight: { seq: 3, events: [ev("inflight", T0 + 2)], attempts: 1, sentAt: T0 },
      seq: 3,
      seen: [],
    });
    state.wakeQueue.items = [ev("current", T0 + 3)];
    expect(await restoreWakeQueue(w.caps)).toBe(1);
    expect(state.wakeQueue.items[0]?.text).toBe("current");
    expect(await restoreWakeQueue(w.caps)).toBe(1);
  });

  it("目印が会話に出た送りかけは戻さない", async () => {
    const w = world();
    w.files[`/home/t/.local/share/quartetto/${WAKE_QUEUE_FILE}`] = JSON.stringify({
      items: [],
      inflight: { seq: 3, events: [ev("inflight", T0)], attempts: 1, sentAt: T0 },
      seq: 3,
      seen: [],
    });
    w.setRecent([{ role: "user", text: `${wakeMarker(3)}Worker 1` }]);
    expect(await restoreWakeQueue(w.caps)).toBe(0);
  });

  it("控えの書き込みは呼び出し順に終わり、古い snapshot が新しい控えを上書きしない", async () => {
    const w = world();
    const writes: string[] = [];
    let releaseFirst: () => void = () => undefined;
    const caps = {
      ...w.caps,
      fsWrite: async (_path: string, text: string) => {
        if (writes.length === 0) {
          await new Promise<void>((r) => {
            releaseFirst = r;
          });
        }
        writes.push(text);
      },
    } as unknown as Caps;
    state.wakeQueue.seq = 1;
    const first = persistWakeQueue(caps);
    state.wakeQueue.seq = 2;
    const second = persistWakeQueue(caps);
    await new Promise((r) => setTimeout(r, 0));
    releaseFirst();
    await Promise.all([first, second]);
    expect(writes.map((t) => (JSON.parse(t) as { seq: number }).seq)).toEqual([1, 2]);
  });
});

describe("起こした回数を数える", () => {
  it("送るたびに wake.log へ1行と Hub の conductor.wake を書き、載せ直しは数えない", async () => {
    const w = world();
    workerFinished("lse_a", T0);
    await flushWake(w.caps, HUB, { now: T0 + ATTENTION_GATHER_MS });
    const logged = w.runs.filter((r) => r[0] === "sh" && (r[2] ?? "").includes("wake.log"));
    expect(logged).toHaveLength(1);
    const line = JSON.parse(logged[0]?.[4] ?? "{}") as Record<string, unknown>;
    expect(line).toMatchObject({
      seq: 1,
      trigger: "attention",
      route: "submit",
      counts: { human: 0, attention: 1, info: 0 },
    });
    const events = w.posted.filter((p) => p.url.endsWith("/v1/events"));
    expect(events.map((e) => e.body.type)).toEqual(["conductor.wake"]);
    // ターンの途中に載せた分は route: context で1回だけ数える
    state.conductorWorking = true;
    state.lastToolCallAt = Date.now();
    w.pending.push({ id: "con_1", action: "note", ref: null, text: "x" });
    await deliverPendingConsoleMessages(w.caps, HUB);
    await deliverPendingConsoleMessages(w.caps, HUB);
    const routes = w.posted
      .filter((p) => p.url.endsWith("/v1/events"))
      .map((p) => (p.body.payload as { route: string }).route);
    expect(routes).toEqual(["submit", "context"]);
  });
});

describe("起動し直しの文は送り出し直前に作り直す", () => {
  it("控えに残った古い lease 一覧ではなく、送る時点の一覧で送る", async () => {
    const w = world();
    enqueue(
      {
        kind: "restart",
        ref: "session",
        action: "start",
        category: "attention",
        text: "起動し直しました\n  - lease lse_old",
        refresh: "restart",
      },
      T0,
    );
    registerRestartRefresher(async () => "起動し直しました\n  - lease lse_new");
    const r = await flushWake(w.caps, HUB, { now: T0 });
    expect(r.text).toContain("lse_new");
    expect(r.text).not.toContain("lse_old");
  });
});

describe("いまの状態のまとめ (差分)", () => {
  const items = [
    { label: "Worker lse_a（mac-a）", value: "working（3分前から）" },
    { label: "判断待ち", value: "2 件" },
  ];
  it("前が無いか全部を出すときは全項目、そうでなければ変わった項目だけを「前 → 後」で出す", () => {
    expect(briefLines(null, items, false)).toEqual([
      "- Worker lse_a（mac-a）：working（3分前から）",
      "- 判断待ち：2 件",
    ]);
    const prev = { "Worker lse_a（mac-a）": "working（1分前から）", 判断待ち: "2 件" };
    // 経過だけが変わったものは出さない
    expect(briefLines(prev, items, false)).toEqual([]);
    expect(briefLines(prev, [{ label: "判断待ち", value: "3 件" }], false)).toEqual([
      "- 判断待ち：2 件 → 3 件",
      "- Worker lse_a（mac-a）：working → 終わった",
    ]);
    expect(briefLines(prev, items, true)).toHaveLength(2);
  });
});

it("送信中に届いた発言を次の配信に残し、先の受領確認で消さない", async () => {
  const w = world();
  const human = (id: string, receipt: number) =>
    enqueue(
      {
        kind: "human",
        ref: id,
        action: "note",
        category: "human",
        messageId: id,
        text: id,
        receipt,
      },
      T0,
    );
  human("first", 41);
  const submit = w.caps.promptSubmit;
  w.caps.promptSubmit = async (text) => {
    human("second", 42);
    return submit(text);
  };
  const first = await flushWake(w.caps, HUB, { now: T0 + HUMAN_GATHER_MS });
  expect(first.sent).toBe(true);
  expect(first.text).not.toContain("second");
  expect(state.wakeQueue.items.map((e) => e.receipts)).toEqual([[42]]);
  expect(state.wakeQueue.inflight?.events[0]?.receipts).toEqual([41]);
  seeMarker(w, first.text ?? "");
  await confirmWake(w.caps, HUB);
  expect(state.wakeQueue.items.map((e) => e.receipts)).toEqual([[42]]);
});

it("同じボタンの再操作を前回の表示の目印で既読にしない", async () => {
  const w = world();
  const go = (seq: number) =>
    enqueue(
      {
        kind: "human",
        ref: "task",
        action: "go",
        category: "human",
        messageId: `msg${seq}`,
        receipt: seq,
        text: "go",
      },
      T0,
    );
  go(1);
  const first = await carryHumanForToolContext(w.caps, HUB, T0);
  go(2);
  seeMarker(w, first ?? "");
  await confirmWake(w.caps, HUB);
  expect(state.wakeQueue.items[0]?.receipts).toEqual([1, 2]);
});

it("再確認で期限の変わった通知を取り下げて会話を起こさない", async () => {
  const w = world({ openLeases: [] });
  const prev = state.sessionId;
  state.sessionId = "reader";
  try {
    enqueue(
      {
        kind: "worker",
        ref: "closed",
        action: "needs_input",
        category: "attention",
        receipt: 99,
        text: "確認",
        recheck: { check: "lease-open", refs: ["closed"] },
      },
      T0,
    );
    const result = await flushWake(w.caps, HUB, { now: T0 + ATTENTION_GATHER_MS });
    expect(result.sent).toBe(false);
    expect(w.posted.find((p) => p.url.endsWith("/inbox/ack"))?.body).toEqual({
      owner: "reader",
      receipts: [{ seq: 99, outcome: "dismissed" }],
    });
    expect(state.wakeQueue.items).toHaveLength(0);
  } finally {
    state.sessionId = prev;
  }
});
