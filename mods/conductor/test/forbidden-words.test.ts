import { beforeEach, describe, expect, it } from "vitest";
import type { HubFetch } from "../src/caps.js";
import {
  checkForbiddenHumanWords,
  findForbiddenHumanWord,
  resetForbiddenWordsBounce,
} from "../src/forbidden-words.js";
import { emptyWakeQueue, state } from "../src/state.js";
import { runHubTool } from "../src/tools.js";

describe("人間に出す文の禁じ語", () => {
  beforeEach(() => {
    resetForbiddenWordsBounce();
    state.wakeQueue = emptyWakeQueue();
  });

  it("禁じ語の形をすべて見つけ、台の名前は通す", () => {
    expect(findForbiddenHumanWord("2 台目の Mac で見ます")).toBe("2 台目の Mac");
    expect(findForbiddenHumanWord("2台目の Mac で見ます")).toBe("2台目");
    expect(findForbiddenHumanWord("2 台目で見ます")).toBe("2 台目");
    expect(findForbiddenHumanWord("二台目で見ます")).toBe("二台目");
    expect(findForbiddenHumanWord("mac02 で見ます")).toBeNull();
    expect(findForbiddenHumanWord("mac01 と win01 で見ます")).toBeNull();
  });

  it("qt_console_reply に禁じ語があれば断り、mac02 と書いた文は通る", async () => {
    const calls: string[] = [];
    const fetch = (async (url: string) => {
      calls.push(url);
      return {
        ok: true,
        status: 201,
        headers: {},
        text: JSON.stringify({ id: "cor_0123456789abcdef" }),
      };
    }) as unknown as HubFetch;

    const refused = await runHubTool(fetch, "https://hub.example", "qt_console_reply", {
      text: "2 台目の Mac で確かめます",
    });
    expect(refused).toMatchObject({ error: { code: "validation_failed" } });
    expect(JSON.stringify(refused)).toContain("台は名前（mac01・mac02・win01）で書く");
    expect(calls).toEqual([]);

    const passed = await runHubTool(fetch, "https://hub.example", "qt_console_reply", {
      text: "mac02 で確かめます",
    });
    expect(passed).toEqual({ id: "cor_0123456789abcdef" });
    expect(calls).toEqual(["https://hub.example/v1/console/replies"]);
  });

  it("ターンの文に禁じ語があれば1回だけ差し戻し、2回目は通す", () => {
    expect(checkForbiddenHumanWords("2 台目の Mac で確かめました", "turn-1")).toBe("bounced");
    expect(state.wakeQueue.items).toHaveLength(1);
    expect(state.wakeQueue.items[0]?.category).toBe("attention");
    expect(state.wakeQueue.items[0]?.text).toContain("台は名前（mac01・mac02・win01）で書き");

    expect(checkForbiddenHumanWords("2台目で確かめました", "turn-2")).toBe("passed");
    expect(state.wakeQueue.items).toHaveLength(1);

    // 禁じ語の無いターンの後は、再び差し戻せる
    expect(checkForbiddenHumanWords("mac02 で確かめました", "turn-3")).toBe("passed");
    expect(checkForbiddenHumanWords("二台目で確かめました", "turn-4")).toBe("bounced");
    expect(state.wakeQueue.items).toHaveLength(1);
    expect(state.wakeQueue.items[0]?.count).toBe(2);
  });
});
