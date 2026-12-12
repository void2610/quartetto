// 人間に出す文の禁じ語。ホスト名は Hub のホスト ID で書き、判断は判断のカードだけで出す。
// qt_console_reply は断り、ターンの文は1回だけ差し戻す
import { enqueue } from "./wake-queue.js";

type ForbiddenKind = "host" | "judgment";

/**
 * 禁じ語の一覧はここ1か所にまとめる。同じ種類の中では長い語を先に置き、見つけた語をそのまま返す。
 * 判断を文で求める言い回しは、判断のカード (qt_agenda_add の kind question_to_human) で出すものなので止める。
 */
const FORBIDDEN_HUMAN_PHRASES: readonly { phrase: string; kind: ForbiddenKind }[] = [
  { phrase: "2 台目の Mac", kind: "host" },
  { phrase: "2 台目", kind: "host" },
  { phrase: "2台目", kind: "host" },
  { phrase: "二台目", kind: "host" },
  { phrase: "よければ言ってください", kind: "judgment" },
  { phrase: "よければ言ってほしい", kind: "judgment" },
  { phrase: "よければ教えてください", kind: "judgment" },
  { phrase: "よければ教えてほしい", kind: "judgment" },
  { phrase: "してもよいですか", kind: "judgment" },
  { phrase: "してもいいですか", kind: "judgment" },
  { phrase: "してよいですか", kind: "judgment" },
  { phrase: "していいですか", kind: "judgment" },
  { phrase: "ご判断をください", kind: "judgment" },
  { phrase: "ご判断ください", kind: "judgment" },
  { phrase: "判断をください", kind: "judgment" },
  { phrase: "どうしましょうか", kind: "judgment" },
  { phrase: "どうしますか", kind: "judgment" },
  { phrase: "いかがでしょうか", kind: "judgment" },
  { phrase: "いかがですか", kind: "judgment" },
  { phrase: "してよければ", kind: "judgment" },
];

/** 判断のカードへの案内。断りの文と差し戻しの文で同じにする */
const JUDGMENT_GUIDANCE =
  "判断は qt_agenda_add の kind question_to_human のカードで出す。おすすめがある決めはその案で進め、『こう決めた』と書く";

function findForbiddenEntry(text: string): { phrase: string; kind: ForbiddenKind } | null {
  // 判断を求める言い回しは、「」と `` の中の引用 (決まりの説明など) では求めていないので見ない
  const unquoted = text.replace(/「[^「」\n]*」/g, "").replace(/`[^`\n]*`/g, "");
  return (
    FORBIDDEN_HUMAN_PHRASES.find((entry) =>
      (entry.kind === "judgment" ? unquoted : text).includes(entry.phrase),
    ) ?? null
  );
}

/** 文に含まれる禁じ語を返す。無ければ null */
export function findForbiddenHumanWord(text: string): string | null {
  return findForbiddenEntry(text)?.phrase ?? null;
}

/** qt_console_reply を断るときの文 */
export function forbiddenHumanWordRefusal(word: string): string {
  const kind = FORBIDDEN_HUMAN_PHRASES.find((entry) => entry.phrase === word)?.kind;
  if (kind === "judgment") {
    return `「${word}」のように判断を文で求めないでください。${JUDGMENT_GUIDANCE}`;
  }
  return `「${word}」は使わないでください。ホスト名は Hub に登録されたホスト ID で指定してください`;
}

export type ForbiddenWordsResult = "bounced" | "passed";

/** 差し戻し済みか。2回目は通し、禁じ語の無いターンで戻す (差し戻しの繰り返しを防ぐ) */
let bounced = false;

/** テストと起動し直しのために差し戻しの控えを戻す */
export function resetForbiddenWordsBounce(): void {
  bounced = false;
}

/** ターンの終わりの判定。禁じ語があれば要対応として起こしに積んで1回だけ差し戻し、2回目は通す (dedupe はターンごと) */
export function checkForbiddenHumanWords(
  answer: string | undefined,
  turnId: string | undefined,
  now: number = Date.now(),
): ForbiddenWordsResult {
  const entry = answer ? findForbiddenEntry(answer) : null;
  if (!entry) {
    resetForbiddenWordsBounce();
    return "passed";
  }
  if (bounced) return "passed";
  const text =
    entry.kind === "judgment"
      ? `ターンの文に「${entry.phrase}」があります。判断を文で求めないでください。${JUDGMENT_GUIDANCE}。必要なら訂正を出してください。`
      : `ターンの文に「${entry.phrase}」があります。対象が特定できません。Hub に登録されたホスト ID を使い、必要なら訂正を出してください。`;
  const queued = enqueue(
    {
      kind: "conductor",
      ref: "forbidden-words",
      action: "ask",
      category: "attention",
      text,
      dedupe: `forbidden-words:${turnId ?? now}`,
    },
    now,
  );
  if (!queued) return "passed";
  bounced = true;
  return "bounced";
}
