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
    expect(findForbiddenHumanWord("host-b で見ます")).toBeNull();
    expect(findForbiddenHumanWord("host-a と host-c で見ます")).toBeNull();
  });

  it("qt_console_reply に禁じ語があれば断り、ホスト ID で書いた文は通る", async () => {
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
    expect(JSON.stringify(refused)).toContain(
      "ホスト名は Hub に登録されたホスト ID で指定してください",
    );
    expect(calls).toEqual([]);

    const passed = await runHubTool(fetch, "https://hub.example", "qt_console_reply", {
      text: "host-b で確かめます",
    });
    expect(passed).toEqual({ id: "cor_0123456789abcdef" });
    expect(calls).toEqual(["https://hub.example/v1/conductor/session/output"]);
  });

  it("判断を文で求める言い回しをすべて見つける", () => {
    expect(findForbiddenHumanWord("再開してよければ言ってください")).toBe("よければ言ってください");
    expect(findForbiddenHumanWord("別の案がよければ言ってほしい")).toBe("よければ言ってほしい");
    expect(findForbiddenHumanWord("再開してよければ進めます")).toBe("してよければ");
    expect(findForbiddenHumanWord("期限切れの2件はどうしますか")).toBe("どうしますか");
    expect(findForbiddenHumanWord("この形でいかがですか")).toBe("いかがですか");
    expect(findForbiddenHumanWord("再開してもよいですか")).toBe("してもよいですか");
    expect(findForbiddenHumanWord("ご判断ください")).toBe("ご判断ください");
  });

  it("判断を求めない報告の文は止めない", () => {
    expect(findForbiddenHumanWord("おすすめの案で進め、こう決めたと報告しました")).toBeNull();
    expect(findForbiddenHumanWord("別の案に変えました")).toBeNull();
    expect(findForbiddenHumanWord("判断のカードを出しました")).toBeNull();
    expect(findForbiddenHumanWord("期限切れの2件を再開しました")).toBeNull();
    // 引用の中の言い回しは、決まりの説明であって判断の求めではない
    expect(findForbiddenHumanWord("「どうしますか」と文で聞かない決まりにしました")).toBeNull();
  });

  it("qt_console_reply で判断を文で求めると断り、判断のカードへ案内する", async () => {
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
      text: "控えの期限切れ2件は、再開してよければ言ってください",
    });
    expect(refused).toMatchObject({ error: { code: "validation_failed" } });
    expect(JSON.stringify(refused)).toContain(
      "判断は qt_agenda_add の kind question_to_human のカードで出す",
    );
    expect(JSON.stringify(refused)).toContain("『こう決めた』と書く");
    expect(calls).toEqual([]);

    const passed = await runHubTool(fetch, "https://hub.example", "qt_console_reply", {
      text: "期限切れの2件は再開する案で進めます。こう決めました",
    });
    expect(passed).toEqual({ id: "cor_0123456789abcdef" });
    expect(calls).toEqual(["https://hub.example/v1/conductor/session/output"]);
  });

  it("ターンの文で判断を文で求めると差し戻し、判断のカードへ案内する", () => {
    expect(
      checkForbiddenHumanWords("期限切れの2件は、再開してよければ言ってください", "turn-1"),
    ).toBe("bounced");
    expect(state.wakeQueue.items).toHaveLength(1);
    expect(state.wakeQueue.items[0]?.category).toBe("attention");
    expect(state.wakeQueue.items[0]?.text).toContain(
      "判断は qt_agenda_add の kind question_to_human のカードで出す",
    );
    expect(state.wakeQueue.items[0]?.text).toContain("『こう決めた』と書く");

    // 判断を求めない報告のターンは通し、差し戻しの控えも戻る
    expect(checkForbiddenHumanWords("再開する案で進めます。こう決めました", "turn-2")).toBe(
      "passed",
    );
    expect(checkForbiddenHumanWords("どうしますか", "turn-3")).toBe("bounced");
  });

  it("ターンの文に禁じ語があれば1回だけ差し戻し、2回目は通す", () => {
    expect(checkForbiddenHumanWords("2 台目の Mac で確かめました", "turn-1")).toBe("bounced");
    expect(state.wakeQueue.items).toHaveLength(1);
    expect(state.wakeQueue.items[0]?.category).toBe("attention");
    expect(state.wakeQueue.items[0]?.text).toContain("Hub に登録されたホスト ID を使い");

    expect(checkForbiddenHumanWords("2台目で確かめました", "turn-2")).toBe("passed");
    expect(state.wakeQueue.items).toHaveLength(1);

    // 禁じ語の無いターンの後は、再び差し戻せる
    expect(checkForbiddenHumanWords("host-b で確かめました", "turn-3")).toBe("passed");
    expect(checkForbiddenHumanWords("二台目で確かめました", "turn-4")).toBe("bounced");
    expect(state.wakeQueue.items).toHaveLength(1);
    expect(state.wakeQueue.items[0]?.count).toBe(2);
  });
});
