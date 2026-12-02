import { beforeEach, describe, expect, it } from "vitest";
import type { Caps, HubFetch } from "../src/caps.js";
import { deliverPendingConsoleMessages, withToolContext } from "../src/console-deliver.js";
import { checkUnansweredConsole, clearUnanswered } from "../src/console-reply-guard.js";
import { REDELIVER_AFTER_MS, confirmAndRedeliver } from "../src/console-wait.js";
import { state } from "../src/state.js";

const HUB = "http://hub.test";
const MSG = {
  id: "con_c310885bb02b406c",
  action: "note",
  ref: null,
  text: "並べて呼んだ道具の結果が捨てられても届いてほしい",
};

/**
 * 簡易 Hub と、会話 (recentMessages) と [qt-wake] の submit を差し替えられる Caps。
 * readResults が「Conductor の会話に実際に残ったツールの結果」を表す
 */
function fakeWorld() {
  const picked = new Set<string>();
  const deliveredCalls: string[] = [];
  const submitted: string[] = [];
  let readResults: { role: string; text: string }[] = [];
  const fetch = (async (url: string, init?: { method?: string }) => {
    const method = init?.method ?? "GET";
    if (method === "POST" && url.includes(`/v1/console/messages/${MSG.id}/delivered`)) {
      deliveredCalls.push(MSG.id);
      return { ok: true, status: 200, text: JSON.stringify({ delivered_at: "x" }) };
    }
    if (method === "GET" && url.includes("/v1/console/messages")) {
      const items = picked.has(MSG.id) ? [] : [MSG];
      return { ok: true, status: 200, text: JSON.stringify({ items }) };
    }
    if (method === "POST" && url.includes(`/v1/console/messages/${MSG.id}/pick`)) {
      picked.add(MSG.id);
      return { ok: true, status: 200, text: JSON.stringify({ ok: true }) };
    }
    return { ok: true, status: 200, text: "{}" };
  }) as unknown as HubFetch;
  const caps = {
    fetch,
    processRun: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    promptSubmit: async (text: string) => {
      submitted.push(text);
      return { text };
    },
    recentMessages: async () => readResults,
  } as unknown as Caps;
  return {
    caps,
    deliveredCalls,
    submitted,
    setReadResults: (rows: { role: string; text: string }[]) => {
      readResults = rows;
    },
  };
}

type ToolResult = { result: string; context?: string[] };
const bareResult = (name: string): ToolResult => ({ result: name });

function contextOf(r: ToolResult): string {
  return (r.context ?? []).join("\n");
}

beforeEach(() => {
  state.pendingDeliveries = {};
  state.pendingConsoleReplyTo = null;
  state.conductorWorking = false;
  clearUnanswered();
});

describe("並べて呼んだ道具の結果の context が捨てられる場合", () => {
  it("1つの結果だけが読まれても、載せ直しで届き、会話で確かめてから delivered を記録する", async () => {
    const world = fakeWorld();
    // Conductor が道具を3つ並べて呼ぶ。結果が返るたびに未読の配達が走る
    const first = await deliverPendingConsoleMessages(world.caps, HUB);
    const r1 = withToolContext(bareResult("one"), first.appended);
    // 2つ目・3つ目の時点では会話にまだ何も残っていない (1つ目の context は捨てられる側)
    world.setReadResults([]);
    const second = await deliverPendingConsoleMessages(world.caps, HUB);
    const r2 = withToolContext(bareResult("two"), second.appended);
    const third = await deliverPendingConsoleMessages(world.caps, HUB);
    const r3 = withToolContext(bareResult("three"), third.appended);

    // pick は最初の1回だけ。残りの結果にも同じ発言が載るので、どれが残っても届く
    expect(first.picked).toEqual([MSG.id]);
    expect(second.picked).toEqual([]);
    expect(third.picked).toEqual([]);
    for (const r of [r1, r2, r3]) expect(contextOf(r)).toContain(MSG.id);
    // まだ会話に入っていないので delivered は記録されていない
    expect(world.deliveredCalls).toEqual([]);
    expect(state.pendingDeliveries[MSG.id]).toBeDefined();

    // ホストが残したのは2つ目の結果だけだった、という会話の状態で確かめる
    world.setReadResults([{ role: "user", text: contextOf(r2) }]);
    const out = await confirmAndRedeliver(world.caps, HUB, Date.now() + 1_000);
    expect(out.confirmed).toBe(1);
    expect(world.deliveredCalls).toEqual([MSG.id]);
    expect(state.pendingDeliveries[MSG.id]).toBeUndefined();
    expect(world.submitted).toEqual([]);
  });

  it("どの結果も読まれなければ delivered は記録されず、[qt-wake] で渡し直す", async () => {
    const world = fakeWorld();
    const first = await deliverPendingConsoleMessages(world.caps, HUB);
    withToolContext(bareResult("one"), first.appended);
    // 読まれたのは発言の載っていない別の結果だけ
    world.setReadResults([{ role: "user", text: "別の道具の結果" }]);
    const t0 = Date.now();
    // trackDelivery の lastAt を確認の窓の外に置く (渡してから時間がたった状態)
    const cur = state.pendingDeliveries[MSG.id];
    if (cur) state.pendingDeliveries = { [MSG.id]: { ...cur, lastAt: t0 - REDELIVER_AFTER_MS } };
    const out = await confirmAndRedeliver(world.caps, HUB, t0);
    expect(out).toEqual({ confirmed: 0, resent: 1, gaveUp: 0 });
    expect(world.deliveredCalls).toEqual([]);
    expect(world.submitted).toHaveLength(1);
    expect(world.submitted[0]).toContain(`人間（Console・${MSG.id}）`);
    expect(world.submitted[0]).toContain(MSG.text ?? "");
    expect(state.pendingDeliveries[MSG.id]).toBeDefined();
  });

  it("context が捨てられても、pick した時点の控えで次のツールが止まり、理由に本文が出る", async () => {
    const world = fakeWorld();
    await deliverPendingConsoleMessages(world.caps, HUB);
    // 並べて出ていた呼び出しの分は通し、その次から止める
    expect(checkUnansweredConsole("Bash")).toBeNull();
    const denied = checkUnansweredConsole("Read");
    expect(denied?.deny).toContain(MSG.id);
    expect(denied?.deny).toContain("並べて呼んだ道具の結果が捨てられても");
  });
});

describe("返事を書いたら届いたとみなす", () => {
  it("控えにある発言を delivered にして控えから消す。控えに無い id は何もしない", async () => {
    const { confirmByReply } = await import("../src/console-wait.js");
    const { state } = await import("../src/state.js");
    state.pendingDeliveries = {
      con_a: { text: "x", attempts: 1, lastAt: 0 },
      con_b: { text: "y", attempts: 1, lastAt: 0 },
    };
    const posted: string[] = [];
    const caps = {
      fetch: async (url: string) => {
        posted.push(url);
        return { ok: true, status: 200, text: "{}" };
      },
    } as never;
    const n = await confirmByReply(caps, "https://hub", ["con_a", "con_zzz", "con_a"]);
    expect(n).toBe(1);
    expect(Object.keys(state.pendingDeliveries)).toEqual(["con_b"]);
    expect(posted.some((u) => u.includes("/v1/console/messages/con_a/delivered"))).toBe(true);
  });
});
