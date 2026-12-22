import { describe, expect, it } from "vitest";
import { shownTaskTitle, taskTitleOf } from "../src/pure/task-title.js";

describe("依頼文から作るタスクの名前", () => {
  it.each([
    [
      "https://github.com/example/game\n\n時間切れになるテストを直す。\n詳細…",
      "時間切れになるテストを直す",
    ],
    [
      "リポジトリ: https://github.com/example/game\n一覧を並べ替えられるようにする",
      "一覧を並べ替えられるようにする",
    ],
    ["# 目的\n- 検索を速くする", "検索を速くする"],
    [
      "読み取りだけの短い調査です。コードの変更、commit、push はしないでください。落ちたテストの名前を調べる。",
      "落ちたテストの名前を調べる",
    ],
    ["順番待ちの動作確認 (1/2)。リポジトリには何も変更を加えない。", "順番待ちの動作確認 (1/2)"],
    ["Fix the flaky test. Do not push.", "Fix the flaky test."],
    ["大事なこと: 応答は1回だけ返してください。\n落ちた2件を比べる", "落ちた2件を比べる"],
  ])("%s", (goal, title) => {
    expect(taskTitleOf(goal)).toBe(title);
  });

  it("名前になる文が無ければ1行目を使い、長い文は80字で切る", () => {
    expect(taskTitleOf("https://github.com/example/game")).toBe("https://github.com/example/game");
    expect(taskTitleOf("あ".repeat(100))).toHaveLength(80);
  });

  it("人や AI が付けた名前は変えない", () => {
    const goal = "https://github.com/example/game\n一覧を直す";
    expect(shownTaskTitle("https://github.com/example/game", goal)).toBe("一覧を直す");
    expect(shownTaskTitle("別の名前", goal)).toBe("別の名前");
    expect(shownTaskTitle("名前だけ", undefined)).toBe("名前だけ");
  });
});
