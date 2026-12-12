import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { selectThreadPanelItemsBySentAt } from "../src/panel.js";
import {
  combineSentAts,
  latestSentAt,
  sentAtOfDay,
  sentAtsFromDividerTexts,
} from "../src/sent-at.js";

const THREAD_URL = "https://muse.ai/thread/aaaaaaaa-1111-4111-8111-111111111111";
const THREAD_ID = "aaaaaaaa-1111-4111-8111-111111111111";

async function loadSentAt(dir: string) {
  process.env.QT_MUSE_SENT_DIR = dir;
  vi.resetModules();
  return import("../src/sent-at.js");
}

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

  it("画面の区切りの文字の並びから、今日の時刻の並びを作る", () => {
    expect(sentAtsFromDividerTexts(["15:48", "15:50", "16:12"])).toEqual([
      "15:48",
      "15:50",
      "16:12",
    ]);
    // 重なりは 1 件だけ残す
    expect(sentAtsFromDividerTexts(["15:48", "15:48", "15:50"])).toEqual(["15:48", "15:50"]);
    expect(sentAtsFromDividerTexts([])).toEqual([]);
    expect(sentAtsFromDividerTexts([null, undefined, ""])).toEqual([]);
  });

  it("「昨日」など今日の HH:MM でない区切りは並びに入らない", () => {
    expect(sentAtsFromDividerTexts(["昨日", "15:48", "昨日 15:50", "16:12"])).toEqual([
      "15:48",
      "16:12",
    ]);
    expect(sentAtsFromDividerTexts(["昨日", "12月9日", "15:48"])).toEqual(["15:48"]);
    expect(combineSentAts(["昨日", "15:48"], ["15:50"])).toEqual(["15:50", "15:48"]);
  });

  it("区切りの並びと控えを合わせると、控えが最後の時刻だけでも最初の指示の項目が選ばれる", () => {
    // c740639 の前に始めたスレッド: 控えは古い形式で 16:12 だけ。
    // 画面の区切りは 15:48・15:50・16:12 のすべてが読める
    const sentAts = combineSentAts(sentAtsFromDividerTexts(["15:48", "15:50", "16:12"]), ["16:12"]);
    expect(sentAts).toEqual(["16:12", "15:48", "15:50"]);
    const mine = {
      lines: ["作業", "実行中", "15:48"],
      iconPath: null,
      day: "今日",
      link: null,
    };
    const earlier = {
      lines: ["前の作業", "済み", "8:37"],
      iconPath: null,
      day: "今日",
      link: null,
    };
    expect(selectThreadPanelItemsBySentAt([mine, earlier], sentAts, ["15:48"])).toEqual([mine]);
    // 控えだけ (16:12) では選ばれないことも確かめる
    expect(selectThreadPanelItemsBySentAt([mine, earlier], ["16:12"], ["16:12"])).toEqual([]);
    // 同じ窓に他のスレッドの項目が近くにあれば選ばない守りは変わらない
    const other = { ...mine, lines: ["別のスレッド", "実行中", "15:49"] };
    expect(selectThreadPanelItemsBySentAt([mine, other], sentAts, ["15:48"])).toEqual([]);
  });

  it("画面から読んだ時刻を、控えの並びの 1 件として扱う", () => {
    expect(combineSentAts("15:48", ["15:50", "16:01"])).toEqual(["15:50", "16:01", "15:48"]);
    expect(combineSentAts("15:50", ["15:50"])).toEqual(["15:50"]);
    expect(combineSentAts(null, ["15:50"])).toEqual(["15:50"]);
    expect(combineSentAts("昨日 15:48", ["15:50"])).toEqual(["15:50"]);
    expect(combineSentAts("15:48", [])).toEqual(["15:48"]);
    // 並びで渡しても、重ねずに合わせる
    expect(combineSentAts(["15:48", "15:50", "16:12"], ["16:12"])).toEqual([
      "16:12",
      "15:48",
      "15:50",
    ]);
    expect(combineSentAts([], ["15:50"])).toEqual(["15:50"]);
  });

  it("古い形式の控え {sent_at: ISO} を読める", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qt-muse-sent-"));
    writeFileSync(
      join(dir, `${THREAD_ID}.json`),
      JSON.stringify({ sent_at: new Date(2026, 11, 9, 15, 48).toISOString() }),
    );
    const mod = await loadSentAt(dir);
    const now = new Date(2026, 11, 9, 16, 5);
    expect(mod.recordedSentAts(THREAD_URL, now)).toEqual(["15:48"]);
    expect(mod.recordedSentAt(THREAD_URL, now)).toBe("15:48");
    // 日付が変われば捨てる
    expect(mod.recordedSentAts(THREAD_URL, new Date(2026, 11, 10, 0, 1))).toEqual([]);
  });

  it("送るたびに今日の時刻が新しい順に積まれ、古い形式も新しい形式へ移る", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qt-muse-sent-"));
    writeFileSync(
      join(dir, `${THREAD_ID}.json`),
      JSON.stringify({ sent_at: new Date(2026, 11, 8, 23, 59).toISOString() }),
    );
    const mod = await loadSentAt(dir);
    mod.recordSentAt(THREAD_URL, new Date(2026, 11, 9, 15, 48));
    mod.recordSentAt(THREAD_URL, new Date(2026, 11, 9, 15, 50));
    mod.recordSentAt(THREAD_URL, new Date(2026, 11, 9, 16, 1));
    const now = new Date(2026, 11, 9, 16, 5);
    // 前日の控えは捨てられ、今日の 3 件が新しい順に残る
    expect(mod.recordedSentAts(THREAD_URL, now)).toEqual(["16:01", "15:50", "15:48"]);
    const saved = JSON.parse(readFileSync(join(dir, `${THREAD_ID}.json`), "utf8")) as {
      sent_ats?: string[];
    };
    expect(saved.sent_ats).toHaveLength(3);
    expect(saved.sent_ats?.[0]).toBe(new Date(2026, 11, 9, 16, 1).toISOString());
  });

  it("控えは最大 10 件までで、古いものから落ちる", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qt-muse-sent-"));
    const mod = await loadSentAt(dir);
    for (let minute = 0; minute < 12; minute++) {
      mod.recordSentAt(THREAD_URL, new Date(2026, 11, 9, 10, minute));
    }
    const list = mod.recordedSentAts(THREAD_URL, new Date(2026, 11, 9, 12, 0));
    expect(list).toHaveLength(10);
    expect(list[0]).toBe("10:11");
    expect(list).not.toContain("10:00");
  });
});
