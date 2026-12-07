import { describe, expect, it } from "vitest";
import { parseUsageText, resetDateToIso } from "../src/usage-parse.js";

// 2026-12-01 に mac-a の実画面で確認した設定ダイアログの「利用状況」
const JA_DIALOG = [
  "設定",
  "一般",
  "利用状況",
  "無料プラン",
  "1週間の上限は12月4日にリセットされます",
  "100%使用済み",
  "追加のトークン",
  "有効期限なし",
  "19%使用済み(残り32億トークン)",
  "アップグレード",
].join("\n");

const EN_DIALOG = [
  "Settings",
  "General",
  "Usage",
  "Free plan",
  "Weekly limit resets Dec 4",
  "100% used",
  "Additional tokens",
  "No expiry",
  "19% used (3.2B tokens left)",
  "Upgrade",
].join("\n");

describe("Muse の利用状況の読み取り", () => {
  const now = new Date("2026-12-01T02:00:00.000Z");

  it("日本語の画面から週間と追加トークンを取り出す", () => {
    const windows = parseUsageText(JA_DIALOG, now);
    expect(windows).toHaveLength(2);
    expect(windows[0]).toMatchObject({ kind: "seven_day", percent_used: 100 });
    // 12月4日 0:00 JST
    expect(windows[0]?.resets_at).toBe("2026-12-03T15:00:00.000Z");
    expect(windows[1]).toEqual({
      kind: "extra_tokens",
      percent_used: 19,
      resets_at: null,
      remaining: "残り32億トークン",
    });
  });

  it("英語の画面からも取り出す", () => {
    const windows = parseUsageText(EN_DIALOG, now);
    expect(windows).toHaveLength(2);
    expect(windows[0]).toMatchObject({ kind: "seven_day", percent_used: 100 });
    expect(windows[1]).toMatchObject({
      kind: "extra_tokens",
      percent_used: 19,
      remaining: "3.2B tokens left",
    });
  });

  it("利用状況が無い文では空を返す", () => {
    expect(parseUsageText("設定\n一般\n言語", now)).toEqual([]);
  });

  it("過ぎた日付は来年にする", () => {
    expect(resetDateToIso("1週間の上限は11月30日にリセットされます", now)).toBe(
      "2027-11-29T15:00:00.000Z",
    );
  });
});
