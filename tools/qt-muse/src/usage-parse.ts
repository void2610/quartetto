// Muse の設定ダイアログの「利用状況」の文から使用量の窓を取り出す。
// 実画面 (2026-12-01 確認) の形:
//   利用状況 / 無料プラン / 1週間の上限は12月4日にリセットされます / 100%使用済み /
//   追加のトークン / 有効期限なし / 19%使用済み(残り32億トークン)
// 画面は日付しか出さないため、戻り時刻はその日の 0:00 (JST) とする。
import type { UsageWindow } from "@quartetto/core/pure/usage";

const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

/** 「12月4日」「Dec 4」を、その日付の直近の未来 (JST 0:00) の ISO にする */
export function resetDateToIso(text: string, now: Date): string | null {
  let month: number | null = null;
  let day: number | null = null;
  const ja = text.match(/(\d{1,2})月(\d{1,2})日/);
  if (ja?.[1] && ja[2]) {
    month = Number(ja[1]);
    day = Number(ja[2]);
  } else {
    const en = text.match(/([A-Za-z]+)\s+(\d{1,2})/);
    if (en?.[1] && en[2]) {
      month = MONTHS[en[1].slice(0, 3).toLowerCase()] ?? null;
      day = Number(en[2]);
    }
  }
  if (!month || !day) return null;
  // JST の今日を求め、過ぎていれば来年にする
  const jstNow = new Date(now.getTime() + 9 * 60 * 60_000);
  let year = jstNow.getUTCFullYear();
  const candidate = Date.UTC(year, month - 1, day) - 9 * 60 * 60_000;
  if (candidate + 24 * 60 * 60_000 <= now.getTime()) year += 1;
  return new Date(Date.UTC(year, month - 1, day) - 9 * 60 * 60_000).toISOString();
}

const PCT_USED = /(\d+(?:\.\d+)?)\s*%\s*(?:使用済み|used)/i;

/** 設定ダイアログの全文から、週間の窓と追加トークンの窓を取り出す。読めなければ空 */
export function parseUsageText(text: string, now: Date): UsageWindow[] {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const windows: UsageWindow[] = [];

  // 週間: リセットの行 + その後の使用率の行
  const resetIdx = lines.findIndex(
    (l) => /1週間の上限は.+にリセット/.test(l) || /weekly limit resets/i.test(l),
  );
  const resetLine = resetIdx >= 0 ? lines[resetIdx] : undefined;
  if (resetLine) {
    const resetsAt = resetDateToIso(resetLine, now);
    for (let i = resetIdx + 1; i < Math.min(lines.length, resetIdx + 4); i++) {
      const line = lines[i];
      if (!line) continue;
      const m = line.match(PCT_USED);
      if (m?.[1]) {
        windows.push({ kind: "seven_day", percent_used: Number(m[1]), resets_at: resetsAt });
        break;
      }
    }
  }

  // 追加トークン: 見出しの後の「N%使用済み(残り…)」
  const extraIdx = lines.findIndex(
    (l) => l.includes("追加のトークン") || /additional tokens/i.test(l),
  );
  if (extraIdx >= 0) {
    for (let i = extraIdx + 1; i < Math.min(lines.length, extraIdx + 5); i++) {
      const line = lines[i];
      if (!line) continue;
      const m = line.match(/(\d+(?:\.\d+)?)\s*%\s*(?:使用済み|used)\s*[（(](.+?)[）)]/i);
      if (m?.[1] && m[2]) {
        windows.push({
          kind: "extra_tokens",
          percent_used: Number(m[1]),
          resets_at: null,
          remaining: m[2].trim(),
        });
        break;
      }
      const bare = line.match(PCT_USED);
      if (bare?.[1]) {
        windows.push({
          kind: "extra_tokens",
          percent_used: Number(bare[1]),
          resets_at: null,
          remaining: null,
        });
        break;
      }
    }
  }
  return windows;
}
