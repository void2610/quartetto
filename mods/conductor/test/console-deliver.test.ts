import { beforeEach, describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import {
  appendToToolResult,
  consoleTurnMessageText,
  deliverPendingConsoleMessages,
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
  const fetch = async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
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
  return { fetch, pickCalls };
}

function fakeCaps(fetch: Caps["fetch"], sessionSend?: (text: string) => Promise<boolean>): Caps {
  return { fetch, sessionSend } as unknown as Caps;
}

beforeEach(() => {
  state.pendingConsoleReplyTo = null;
});

describe("ターン内配達 (FIX-57)", () => {
  it("未読を pick して $.session.send でそのターンへ届け、in_reply_to が付く", async () => {
    const hub = fakeHub();
    const sentTexts: string[] = [];
    const caps = fakeCaps(hub.fetch as Caps["fetch"], async (text) => {
      sentTexts.push(text);
      return true;
    });
    const result = await deliverPendingConsoleMessages(caps, HUB);
    expect(result.picked).toEqual([MSG.id]);
    expect(result.sent).toEqual([MSG.id]);
    expect(result.appended).toEqual([]);
    expect(sentTexts).toHaveLength(1);
    expect(sentTexts[0]).toContain(
      "Console から新しい伝言（con_0123456789abcdef）：answer agd_1111111111111111 デプロイする",
    );
    // その後の返事がこの伝言への返事になる
    expect(state.pendingConsoleReplyTo).toBe(MSG.id);
    expect(hub.pickCalls).toEqual([MSG.id]);
  });

  it("session.send が無ければツールの結果へ添える文として返す", async () => {
    const hub = fakeHub();
    const caps = fakeCaps(hub.fetch as Caps["fetch"]);
    const result = await deliverPendingConsoleMessages(caps, HUB);
    expect(result.picked).toEqual([MSG.id]);
    expect(result.sent).toEqual([]);
    expect(result.appended).toEqual([
      "Console から新しい伝言（con_0123456789abcdef）：answer agd_1111111111111111 デプロイする",
    ]);
  });

  it("session.send が届けられなければ (false) 添える文へ回す", async () => {
    const hub = fakeHub();
    const caps = fakeCaps(hub.fetch as Caps["fetch"], async () => false);
    const result = await deliverPendingConsoleMessages(caps, HUB);
    expect(result.sent).toEqual([]);
    expect(result.appended).toHaveLength(1);
  });

  it("pick に失敗した伝言は届けない (wake や待ち受けが先に pick した分)", async () => {
    const hub = fakeHub({ failPick: true });
    const sentTexts: string[] = [];
    const caps = fakeCaps(hub.fetch as Caps["fetch"], async (text) => {
      sentTexts.push(text);
      return true;
    });
    const result = await deliverPendingConsoleMessages(caps, HUB);
    expect(result.picked).toEqual([]);
    expect(result.sent).toEqual([]);
    expect(result.appended).toEqual([]);
    expect(sentTexts).toEqual([]);
    expect(state.pendingConsoleReplyTo).toBeNull();
  });

  it("pick は1回だけ: 届けたあとは pending に残らず、wake で二重に届かない", async () => {
    const hub = fakeHub();
    const caps = fakeCaps(hub.fetch as Caps["fetch"], async () => true);
    const first = await deliverPendingConsoleMessages(caps, HUB);
    expect(first.picked).toEqual([MSG.id]);
    // wake も同じ pending を見るので、2回目の配達では何も来ない
    const second = await deliverPendingConsoleMessages(caps, HUB);
    expect(second.picked).toEqual([]);
    expect(second.sent).toEqual([]);
    expect(hub.pickCalls).toEqual([MSG.id]);
  });

  it("未読が無ければ何もしない", async () => {
    const hub = fakeHub();
    await deliverPendingConsoleMessages(
      fakeCaps(hub.fetch as Caps["fetch"], async () => true),
      HUB,
    );
    const caps = fakeCaps(hub.fetch as Caps["fetch"], async () => true);
    const result = await deliverPendingConsoleMessages(caps, HUB);
    expect(result).toEqual({ picked: [], sent: [], appended: [] });
  });
});

describe("ツールの結果へ添える (FIX-57 手段 b)", () => {
  it("文字列の結果の末尾に足す", () => {
    expect(appendToToolResult("結果", ["伝言"])).toBe("結果\n伝言");
  });
  it("{ result: 文字列 } の末尾に足す", () => {
    expect(appendToToolResult({ result: "結果", other: 1 }, ["伝言"])).toEqual({
      result: "結果\n伝言",
      other: 1,
    });
  });
  it("{ result: text ブロックの配列 } にはブロックを足す", () => {
    const out = appendToToolResult({ result: [{ type: "text", text: "結果" }] }, ["伝言"]) as {
      result: { type: string; text: string }[];
    };
    expect(out.result).toEqual([
      { type: "text", text: "結果" },
      { type: "text", text: "伝言" },
    ]);
  });
  it("形が分からない結果と、添える文が無いときはそのまま返す", () => {
    const weird = { foo: 1 };
    expect(appendToToolResult(weird, ["伝言"])).toBe(weird);
    expect(appendToToolResult("結果", [])).toBe("結果");
  });
  it("伝言の文は action と ref と本文を並べる", () => {
    expect(consoleTurnMessageText(MSG)).toBe(
      "Console から新しい伝言（con_0123456789abcdef）：answer agd_1111111111111111 デプロイする",
    );
    expect(consoleTurnMessageText({ id: "x", action: "note", ref: null, text: null })).toBe(
      "Console から新しい伝言（x）：note",
    );
  });
});
