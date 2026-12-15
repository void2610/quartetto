import { beforeEach, describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import { deliverPendingConsoleMessages } from "../src/console-deliver.js";
import {
  checkUnansweredConsole,
  clearUnanswered,
  markUnanswered,
} from "../src/console-reply-guard.js";
import { state } from "../src/state.js";
import { inboxPage } from "./inbox-fixture.js";

const REPLY = "mcp__quartetto-conductor__qt_console_reply";
const MSG = {
  id: "con_aaaaaaaaaaaaaaaa",
  action: "note",
  ref: null,
  text: "いまの作業を止めて、先に Console の不具合を見てほしい。理由はあとで説明します",
};

beforeEach(() => {
  clearUnanswered();
  state.sessionId = "test";
  state.inboxAfter = 0;
  state.inboxUntil = 0;
  state.pendingConsoleReplyTo = null;
});

describe("人間の発言への返事を先にさせるガード", () => {
  it("未返事の発言が無ければ何も止めない", () => {
    expect(checkUnansweredConsole("Bash")).toBeNull();
    expect(checkUnansweredConsole("Bash")).toBeNull();
  });

  it("渡してから1回目は通し、2回目から止める。理由に id と本文の頭を出す", () => {
    markUnanswered([MSG]);
    expect(checkUnansweredConsole("Bash")).toBeNull();
    const denied = checkUnansweredConsole("Read");
    expect(denied?.deny).toContain("人間の発言に先に返事をする");
    expect(denied?.deny).toContain(MSG.id);
    expect(denied?.deny).toContain("note いまの作業を止めて");
    expect(denied?.deny).toContain("…");
    expect(denied?.deny).not.toContain("理由はあとで説明します");
    // 止めたあとも返事をするまで止め続ける
    expect(checkUnansweredConsole("Bash")).not.toBeNull();
  });

  it("qt_console_reply は通し、控えを消す", () => {
    markUnanswered([MSG]);
    checkUnansweredConsole("Bash");
    expect(checkUnansweredConsole(REPLY)).toBeNull();
    expect(state.unansweredConsole.items).toEqual([]);
    expect(checkUnansweredConsole("Bash")).toBeNull();
  });

  it("返事の道具を読み込む ToolSearch は止めず、数えもしない", () => {
    markUnanswered([MSG]);
    checkUnansweredConsole("Bash");
    expect(checkUnansweredConsole("ToolSearch")).toBeNull();
    expect(checkUnansweredConsole(REPLY)).toBeNull();
    expect(state.unansweredConsole.items).toEqual([]);
  });

  it("新しい発言を渡したら数え直し、両方の id を出す", () => {
    markUnanswered([MSG]);
    checkUnansweredConsole("Bash");
    markUnanswered([{ id: "con_bbbbbbbbbbbbbbbb", action: "note", ref: null, text: "急ぎ" }]);
    expect(checkUnansweredConsole("Bash")).toBeNull();
    const denied = checkUnansweredConsole("Bash");
    expect(denied?.deny).toContain(MSG.id);
    expect(denied?.deny).toContain("con_bbbbbbbbbbbbbbbb「note 急ぎ」");
  });

  it("同じ発言を二度控えない", () => {
    markUnanswered([MSG]);
    markUnanswered([MSG]);
    expect(state.unansweredConsole.items).toHaveLength(1);
  });

  it("ターンの途中に context で渡した発言を未返事として控える", async () => {
    const fetch = async (url: string, init?: { method?: string }) => {
      const method = init?.method ?? "GET";
      const body =
        method === "POST" && url.includes("/inbox/receive") ? inboxPage([MSG]) : { ok: true };
      return { ok: true, status: 200, headers: {}, text: JSON.stringify(body) };
    };
    const caps = {
      fetch,
      processRun: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    } as unknown as Caps;
    const out = await deliverPendingConsoleMessages(caps, "http://hub.test");
    expect(out.picked).toEqual([MSG.id]);
    expect(state.unansweredConsole.items.map((m) => m.id)).toEqual([MSG.id]);
  });
});
