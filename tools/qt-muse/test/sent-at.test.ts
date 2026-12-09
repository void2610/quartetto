import { describe, expect, it } from "vitest";
import { latestSentAt, sentAtOfDay } from "../src/sent-at.js";

describe("送った時刻の控え", () => {
  it("今日の控えだけを、パネルと同じ H:MM で返す", () => {
    const now = new Date(2026, 11, 9, 12, 30);
    expect(sentAtOfDay(new Date(2026, 11, 9, 12, 8).toISOString(), now)).toBe("12:08");
    expect(sentAtOfDay(new Date(2026, 11, 9, 8, 5).toISOString(), now)).toBe("8:05");
    expect(sentAtOfDay(new Date(2026, 11, 8, 12, 8).toISOString(), now)).toBeNull();
    expect(sentAtOfDay("壊れた値", now)).toBeNull();
    expect(sentAtOfDay(null, now)).toBeNull();
  });

  it("画面の区切りが前の指示の時刻のままなら、後で送った控えの時刻を使う", () => {
    // 続けて送った指示の前には区切りが出ず、画面からは 1 通目の時刻しか読めない
    expect(latestSentAt("11:51", "12:08")).toBe("12:08");
    expect(latestSentAt("12:10", "12:08")).toBe("12:10");
    expect(latestSentAt(null, "12:08")).toBe("12:08");
    expect(latestSentAt("昨日 11:51", "12:08")).toBe("12:08");
    expect(latestSentAt("11:51", null)).toBe("11:51");
  });
});
