// Muse の画面は続けて送った発言の前に時刻の区切りを出さないので、送った時刻を手元にも控える
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { minutesOfDay, threadIdFromUrl } from "./panel.js";

const SENT_DIR =
  process.env.QT_MUSE_SENT_DIR ?? join(homedir(), ".local", "share", "qt-muse", "sent");

/** 控えに残す、今日送った時刻の最大件数 (新しい順) */
const MAX_SENT_ATS = 10;

/** 控えた時刻 (ISO) が now と同じ日なら、パネルの項目と同じ H:MM の形で返す */
export function sentAtOfDay(iso: string | null | undefined, now: Date): string | null {
  if (!iso) return null;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime()) || at.toDateString() !== now.toDateString()) return null;
  return `${at.getHours()}:${String(at.getMinutes()).padStart(2, "0")}`;
}

/** 画面の区切りの時刻と控えの時刻のうち、遅い方 (最後の指示に近い方) を返す */
export function latestSentAt(fromPage: string | null, recorded: string | null): string | null {
  if (!fromPage || !/^\d{1,2}:\d{2}$/.test(fromPage)) return recorded;
  if (!recorded) return fromPage;
  return minutesOfDay(recorded) > minutesOfDay(fromPage) ? recorded : fromPage;
}

/**
 * 画面の区切りの文字の並びから、今日の時刻 (HH:MM) の並びを作る純粋な関数。
 * 「昨日」など今日の HH:MM の形でないものは捨て、重なりは最初の 1 件だけ残す。
 * DOM に頼らないため、driver の画面読み取りとは切り分けてテストできる。
 */
export function sentAtsFromDividerTexts(
  dividerTexts: readonly (string | null | undefined)[],
): string[] {
  const list: string[] = [];
  for (const raw of dividerTexts) {
    const text = raw?.trim() ?? "";
    if (/^\d{1,2}:\d{2}$/.test(text) && !list.includes(text)) {
      list.push(text);
    }
  }
  return list;
}

/**
 * 画面から読んだ送信時刻 (1 件または並び) を、控えの並びに合わせた並びを返す。
 * 追記や急かしで控えが進んでも、最初の指示の時刻が並びに残るようにするため。
 * 控えが古い形式で最後の時刻しか無いスレッドでも、画面のすべての区切りを
 * 合わせることで、作業を始めた指示の時刻が並びに入る。
 */
export function combineSentAts(
  fromPage: string | readonly string[] | null,
  recorded: readonly string[],
): string[] {
  const pageAts = sentAtsFromDividerTexts(
    Array.isArray(fromPage) ? fromPage : [fromPage as string | null],
  );
  const list = [...recorded];
  for (const time of pageAts) {
    if (!list.includes(time)) list.push(time);
  }
  return list;
}

/** 控えの JSON (新しい形式 {sent_ats: ISO[]} と古い形式 {sent_at: ISO}) から ISO の並びを取り出す */
export function sentAtIsosFromRecord(raw: unknown): string[] {
  if (!raw || typeof raw !== "object") return [];
  const record = raw as { sent_at?: unknown; sent_ats?: unknown };
  if (Array.isArray(record.sent_ats)) {
    return record.sent_ats.filter((v): v is string => typeof v === "string");
  }
  return typeof record.sent_at === "string" ? [record.sent_at] : [];
}

function readRecord(id: string): unknown {
  try {
    return JSON.parse(readFileSync(join(SENT_DIR, `${id}.json`), "utf8")) as unknown;
  } catch {
    return null;
  }
}

export function recordSentAt(taskUrl: string, at: Date = new Date()): void {
  const id = threadIdFromUrl(taskUrl);
  if (!id) return;
  try {
    mkdirSync(SENT_DIR, { recursive: true });
    // 今日送った時刻だけを新しい順に残す。日付が変わった控えは捨てる
    const kept = sentAtIsosFromRecord(readRecord(id)).filter((iso) => {
      const prev = new Date(iso);
      return !Number.isNaN(prev.getTime()) && prev.toDateString() === at.toDateString();
    });
    const next = [at.toISOString(), ...kept.filter((iso) => iso !== at.toISOString())].slice(
      0,
      MAX_SENT_ATS,
    );
    writeFileSync(join(SENT_DIR, `${id}.json`), JSON.stringify({ sent_ats: next }));
  } catch {
    // 控えは status で経過を拾う手がかりにすぎないので、書けなくても送ったことは失敗にしない
  }
}

/** 今日送った時刻の並び (新しい順) を、パネルの項目と同じ H:MM の形で返す */
export function recordedSentAts(taskUrl: string, now: Date = new Date()): string[] {
  const id = threadIdFromUrl(taskUrl);
  if (!id) return [];
  const list: string[] = [];
  for (const iso of sentAtIsosFromRecord(readRecord(id))) {
    const time = sentAtOfDay(iso, now);
    if (time && !list.includes(time)) list.push(time);
  }
  return list;
}

export function recordedSentAt(taskUrl: string, now: Date = new Date()): string | null {
  return recordedSentAts(taskUrl, now)[0] ?? null;
}
