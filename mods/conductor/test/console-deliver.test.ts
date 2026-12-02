import { beforeEach, describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import {
  canCarryContext,
  consoleTurnMessageText,
  deliverPendingConsoleMessages,
  withToolContext,
} from "../src/console-deliver.js";
import type { ConsoleWaitMessage } from "../src/console-wait.js";
import { state } from "../src/state.js";

const HUB = "http://hub.test";
const MSG: ConsoleWaitMessage = {
  id: "con_0123456789abcdef",
  action: "answer",
  ref: "agd_1111111111111111",
  text: "デプロイする",
};

/** 簡易 Hub: pick された伝言は pending から消える。pickCalls に pick の回数を数える */
function fakeHub(opts: { failPick?: boolean } = {}) {
  const picked = new Set<string>();
  const pickCalls: string[] = [];
  const deliveredCalls: string[] = [];
  const fetch = async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    if (method === "POST" && url.includes(`/v1/console/messages/${MSG.id}/delivered`)) {
      deliveredCalls.push(MSG.id);
      return {
        ok: true,
        status: 200,
        headers: {},
        text: JSON.stringify({ delivered_at: "2026-11-29T12:00:00.000Z" }),
      };
    }
    if (method === "GET" && url.includes("/v1/console/messages")) {
      const items = picked.has(MSG.id) ? [] : [MSG];
      return { ok: true, status: 200, headers: {}, text: JSON.stringify({ items }) };
    }
    if (method === "POST" && url.includes(`/v1/console/messages/${MSG.id}/pick`)) {
      pickCalls.push(MSG.id);
      if (opts.failPick) throw new Error("pick failed");
      picked.add(MSG.id);
      return { ok: true, status: 200, headers: {}, text: JSON.stringify({ ok: true }) };
    }
    return { ok: true, status: 200, headers: {}, text: "{}" };
  };
  return { fetch, pickCalls, deliveredCalls };
}

function fakeCaps(fetch: Caps["fetch"]): Caps {
  return {
    fetch,
    processRun: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  } as unknown as Caps;
}

beforeEach(() => {
  state.pendingConsoleReplyTo = null;
  state.pendingDeliveries = {};
  state.unansweredConsole = { items: [], callsSince: 0 };
  state.conductorWorking = false;
});

describe("ターン内配達 (FIX-57)", () => {
  it("未読を pick してツールの結果の context に載せる文として返し、in_reply_to が付く", async () => {
    const hub = fakeHub();
    const result = await deliverPendingConsoleMessages(fakeCaps(hub.fetch as Caps["fetch"]), HUB);
    expect(result.picked).toEqual([MSG.id]);
    expect(result.appended).toEqual([
      "Console で人間が発言しました（con_0123456789abcdef）：answer agd_1111111111111111 デプロイする",
    ]);
    expect(state.pendingConsoleReplyTo).toBe(MSG.id);
    expect(hub.pickCalls).toEqual([MSG.id]);
    // context に載せただけでは会話に入ったとは限らないので、delivered はまだ記録しない。
    // 代わりに [qt-wake] で渡し直せる文で控えに入れる
    expect(hub.deliveredCalls).toEqual([]);
    expect(state.pendingDeliveries[MSG.id]?.via).toBe("tool_context");
    expect(state.pendingDeliveries[MSG.id]?.attempts).toBe(1);
    expect(state.pendingDeliveries[MSG.id]?.text).toContain(`人間（Console・${MSG.id}）`);
    // pick した時点で未返事として控える
    expect(state.unansweredConsole.items.map((m) => m.id)).toEqual([MSG.id]);
  });

  it("pick に失敗した伝言は届けない (wake や待ち受けが先に pick した分)", async () => {
    const hub = fakeHub({ failPick: true });
    const result = await deliverPendingConsoleMessages(fakeCaps(hub.fetch as Caps["fetch"]), HUB);
    expect(result).toEqual({ picked: [], appended: [] });
    expect(state.pendingConsoleReplyTo).toBeNull();
  });

  it("pick は1回だけ: 次の呼び出しでは pick せず、未確認の控えを次のツールの結果に載せ直す", async () => {
    const hub = fakeHub();
    const caps = fakeCaps(hub.fetch as Caps["fetch"]);
    expect((await deliverPendingConsoleMessages(caps, HUB)).picked).toEqual([MSG.id]);
    const second = await deliverPendingConsoleMessages(caps, HUB);
    expect(second.picked).toEqual([]);
    // 会話に入ったと確かめられていないので、[qt-wake] の文で載せ直す (delivered はまだ記録しない)
    expect(second.appended).toHaveLength(1);
    expect(second.appended[0]).toContain(`人間（Console・${MSG.id}）`);
    expect(second.appended[0]).toContain("デプロイする");
    expect(hub.pickCalls).toEqual([MSG.id]);
    expect(hub.deliveredCalls).toEqual([]);
  });
});

describe("ツールの結果の context に載せる (FIX-57)", () => {
  it("Bash の記録のような形の結果でも、結果を変えずに context の末尾に足す", () => {
    const bash = { result: { stdout: "ok", stderr: "", interrupted: false }, isError: false };
    const out = withToolContext(bash, ["伝言"]) as typeof bash & { context: string[] };
    expect(out.result).toBe(bash.result);
    expect(out.context).toEqual(["伝言"]);
  });
  it("ほかの hook の context は残して後ろに足す", () => {
    const out = withToolContext({ result: "結果", context: ["前の添え書き"] }, ["伝言"]) as {
      context: string[];
    };
    expect(out.context).toEqual(["前の添え書き", "伝言"]);
  });
  it("拒否された結果には載せられないので、pick もしない", () => {
    const denied = { deny: "ガードが止めた" };
    expect(canCarryContext(denied)).toBe(false);
    expect(withToolContext(denied, ["伝言"])).toBe(denied);
    expect(canCarryContext({ result: "結果" })).toBe(true);
  });
  it("伝言の文は action と ref と本文を並べる", () => {
    expect(consoleTurnMessageText(MSG)).toBe(
      "Console で人間が発言しました（con_0123456789abcdef）：answer agd_1111111111111111 デプロイする",
    );
    expect(consoleTurnMessageText({ id: "x", action: "note", ref: null, text: null })).toBe(
      "Console で人間が発言しました（x）：note",
    );
  });
});
