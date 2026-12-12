// 人間に出す文の禁じ語。台は名前 (mac01・mac02・win01) で書く。人間には「2 台目の Mac」のような
// 順番の呼び方ではどの台か分からないため、qt_console_reply は断り、ターンの文は1回だけ差し戻す。
import { enqueue } from "./wake-queue.js";

/** 禁じ語の一覧はここ1か所にまとめる。長い語を先に置き、見つけた語をそのまま返す */
export const FORBIDDEN_HUMAN_WORDS = ["2 台目の Mac", "2 台目", "2台目", "二台目"] as const;

/** 文に含まれる禁じ語を返す。無ければ null */
export function findForbiddenHumanWord(text: string): string | null {
  return FORBIDDEN_HUMAN_WORDS.find((word) => text.includes(word)) ?? null;
}

/** qt_console_reply を断るときの文 */
export function forbiddenHumanWordRefusal(word: string): string {
  return `「${word}」は使わないでください。台は名前（mac01・mac02・win01）で書く`;
}

export type ForbiddenWordsResult = "bounced" | "passed";

/** 差し戻し済みか。2回目は通し、禁じ語の無いターンで戻す (差し戻しの繰り返しを防ぐ) */
let bounced = false;

/** テストと起動し直しのために差し戻しの控えを戻す */
export function resetForbiddenWordsBounce(): void {
  bounced = false;
}

/**
 * ターンの終わりの判定 (turn.complete の段)。ターンの文に禁じ語があれば、要対応として
 * 起こしに積んで1回だけ差し戻す。dedupe はターンごと。2回目は通し、禁じ語の無い
 * ターンが来たら再び差し戻せるようにする。
 */
export function checkForbiddenHumanWords(
  answer: string | undefined,
  turnId: string | undefined,
  now: number = Date.now(),
): ForbiddenWordsResult {
  const word = answer ? findForbiddenHumanWord(answer) : null;
  if (!word) {
    resetForbiddenWordsBounce();
    return "passed";
  }
  if (bounced) return "passed";
  const queued = enqueue(
    {
      kind: "conductor",
      ref: "forbidden-words",
      action: "ask",
      category: "attention",
      text: `ターンの文に「${word}」があります。人間にはどの台か分かりません。台は名前（mac01・mac02・win01）で書き、必要なら訂正を出してください。`,
      dedupe: `forbidden-words:${turnId ?? now}`,
    },
    now,
  );
  if (!queued) return "passed";
  bounced = true;
  return "bounced";
}
