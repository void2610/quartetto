import { describe, expect, it } from "vitest";
import {
  claudePoolUsageOf,
  remainingPercentOf,
  resetsInCompact,
  resetsInLabel,
  sidebarUsageWindows,
  stopUntilOf,
  usageLevelOf,
  usageLimitUntilOf,
  usagePercentOf,
  usageWindowText,
} from "../src/pure/usage.js";

const w = (kind: string, percent_used: number, resets_at: string | null = null) => ({
  kind,
  percent_used,
  resets_at,
});

describe("Claude の契約枠の使用量", () => {
  it("窓ごとの境目で、最も厳しい水準を返す", () => {
    expect(usageLevelOf([w("five_hour", 79), w("seven_day", 84)])).toBe("ok");
    expect(usageLevelOf([w("five_hour", 80), w("seven_day", 10)])).toBe("save");
    expect(usageLevelOf([w("five_hour", 10), w("seven_day", 85)])).toBe("save");
    expect(usageLevelOf([w("five_hour", 95), w("seven_day", 85)])).toBe("stop");
    expect(usageLevelOf([w("five_hour", 50), w("seven_day", 97)])).toBe("stop");
    expect(usageLevelOf([])).toBe("ok");
  });

  it("止める期限は、止める水準の窓が戻る時刻のうち遅いほう", () => {
    const five = "2026-11-30T03:00:00.000Z";
    const week = "2026-12-03T00:00:00.000Z";
    expect(stopUntilOf([w("five_hour", 96, five), w("seven_day", 50, week)])).toBe(five);
    expect(stopUntilOf([w("five_hour", 96, five), w("seven_day", 98, week)])).toBe(week);
    expect(stopUntilOf([w("five_hour", 90, five)])).toBeNull();
  });

  it("上限の期限は、100% の窓が戻る時刻のうち遅いほう。100% 未満と戻り時刻なしは数えない", () => {
    const five = "2026-11-30T03:00:00.000Z";
    const week = "2026-12-03T00:00:00.000Z";
    expect(usageLimitUntilOf([w("five_hour", 100, five), w("seven_day", 50, week)])).toBe(five);
    expect(usageLimitUntilOf([w("five_hour", 100, five), w("seven_day", 100, week)])).toBe(week);
    expect(usageLimitUntilOf([w("five_hour", 99.9, five)])).toBeNull();
    expect(usageLimitUntilOf([w("five_hour", 100, null)])).toBeNull();
    expect(usageLimitUntilOf([w("extra_tokens", 100, five)])).toBeNull();
    expect(usageLimitUntilOf([])).toBeNull();
  });

  it("戻るまでの時間と1行の表示", () => {
    const now = new Date("2026-11-30T01:00:00.000Z");
    expect(resetsInLabel("2026-11-30T01:30:00.000Z", now)).toBe("30分後");
    expect(resetsInLabel("2026-11-30T03:10:00.000Z", now)).toBe("2時間10分後");
    expect(resetsInLabel("2026-12-02T04:00:00.000Z", now)).toBe("2日3時間後");
    expect(resetsInLabel(null, now)).toBeNull();
    expect(usageWindowText(w("five_hour", 42.4, "2026-11-30T03:10:00.000Z"), now)).toBe(
      "5時間 42%（2時間10分後に戻る）",
    );
  });

  it("残りは使用率を 0〜100 に収めて 100 から引き、短い戻り時間は手本の形で出す", () => {
    const now = new Date("2026-11-30T01:00:00.000Z");
    expect(usagePercentOf(w("five_hour", 120))).toBe(100);
    expect(usagePercentOf(w("five_hour", -5))).toBe(0);
    expect(remainingPercentOf(w("five_hour", 27))).toBe(73);
    expect(remainingPercentOf(w("seven_day", 85))).toBe(15);
    expect(resetsInCompact("2026-11-30T01:45:00.000Z", now)).toBe("45m");
    expect(resetsInCompact("2026-11-30T04:49:00.000Z", now)).toBe("3h49m");
    expect(resetsInCompact("2026-12-04T16:00:00.000Z", now)).toBe("4d15h");
    expect(resetsInCompact(null, now)).toBeNull();
  });

  it("Claude の pool は id だけで探し、サイドバーの窓は 5時間・1週間の順で出す", () => {
    const usage = {
      windows: [w("seven_day", 85), w("extra_tokens", 10), w("five_hour", 27)],
      level: "save" as const,
      measured_at: "2026-11-30T01:00:00.000Z",
    };
    const museUsage = {
      windows: [w("seven_day", 10)],
      level: "ok" as const,
      measured_at: "2026-11-30T01:00:00.000Z",
    };
    expect(
      claudePoolUsageOf([
        { id: "muse-subscription", usage: museUsage },
        { id: "claude-subscription", usage },
      ]),
    ).toBe(usage);
    expect(claudePoolUsageOf([{ id: "other", usage }])).toBeNull();
    expect(claudePoolUsageOf([{ id: "muse-subscription", usage: museUsage }])).toBeNull();
    expect(claudePoolUsageOf([])).toBeNull();
    expect(sidebarUsageWindows(usage).map((x) => x.kind)).toEqual(["five_hour", "seven_day"]);
  });

  it("追加トークンは残量の文で出し、水準はほぼ使い切ったときだけ上がる", () => {
    const now = new Date("2026-12-01T01:00:00.000Z");
    const extra = {
      kind: "extra_tokens",
      percent_used: 19,
      resets_at: null,
      remaining: "残り32億トークン",
    };
    expect(usageWindowText(extra, now)).toBe("追加トークン 19%（残り32億トークン）");
    expect(usageLevelOf([extra])).toBe("ok");
    expect(usageLevelOf([w("seven_day", 100), extra])).toBe("ok");
    expect(usageLevelOf([w("seven_day", 100), w("extra_tokens", 92)])).toBe("save");
    expect(usageLevelOf([w("seven_day", 100), w("extra_tokens", 100)])).toBe("stop");
    expect(usageLevelOf([w("seven_day", 20), w("extra_tokens", 100)])).toBe("ok");
    expect(usageLevelOf([{ ...extra, percent_used: 90 }])).toBe("save");
    expect(usageLevelOf([{ ...extra, percent_used: 100 }])).toBe("stop");
    // Muse の週間は seven_day の境目をそのまま使う
    expect(usageLevelOf([w("seven_day", 100)])).toBe("stop");
  });
});
