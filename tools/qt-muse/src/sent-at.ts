// Muse の画面は続けて送った発言の前に時刻の区切りを出さないので、送った時刻を手元にも控える
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { minutesOfDay, threadIdFromUrl } from "./panel.js";

const SENT_DIR =
  process.env.QT_MUSE_SENT_DIR ?? join(homedir(), ".local", "share", "qt-muse", "sent");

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

export function recordSentAt(taskUrl: string, at: Date = new Date()): void {
  const id = threadIdFromUrl(taskUrl);
  if (!id) return;
  try {
    mkdirSync(SENT_DIR, { recursive: true });
    writeFileSync(join(SENT_DIR, `${id}.json`), JSON.stringify({ sent_at: at.toISOString() }));
  } catch {
    // 控えは status で経過を拾う手がかりにすぎないので、書けなくても送ったことは失敗にしない
  }
}

export function recordedSentAt(taskUrl: string, now: Date = new Date()): string | null {
  const id = threadIdFromUrl(taskUrl);
  if (!id) return null;
  try {
    const raw = JSON.parse(readFileSync(join(SENT_DIR, `${id}.json`), "utf8")) as {
      sent_at?: string;
    };
    return sentAtOfDay(raw.sent_at, now);
  } catch {
    return null;
  }
}
