import { splitBareUrls } from "@quartetto/core/pure/console";

export interface DecisionContent {
  projectName: string | null;
  question: string;
  supplement: string | null;
}

/**
 * CN-29: 判断の content を「名前：問い」と説明の欄に分ける。先頭の名前は
 * チップで出すので問いから外す。問いは文で切らず、最初の改行までの全文を
 * 見出しにする (2文の問いも全文)。改行の後ろが説明の欄で、本文にはそれ
 * だけを出す。改行が無ければ全文が問いで、説明は無い
 */
export function parseDecisionContent(content: string): DecisionContent {
  let rest = content.trim();
  let projectName: string | null = null;
  const prefix = /^([^\s：:。．.？?！!]{1,16})[：:](?!\/\/)\s*/.exec(rest);
  if (prefix) {
    projectName = prefix[1] ?? null;
    rest = rest.slice(prefix[0].length);
  }
  const lineEnd = rest.indexOf("\n");
  if (lineEnd >= 0) {
    const question = rest.slice(0, lineEnd).trim();
    const supplement = rest.slice(lineEnd + 1).trim();
    if (question !== "" && supplement !== "") return { projectName, question, supplement };
  }
  return { projectName, question: rest, supplement: null };
}

/**
 * 入口のカードの1行と、判断カードの下の残り・決めた一覧の題名。
 * 問いの最初の文だけを出す (見出しの全文とは分けて、今まで通りにする)
 */
export function decisionTitle(content: string): string {
  const { question } = parseDecisionContent(content);
  const sentenceEnd = sentenceEndOutsideUrls(question);
  if (sentenceEnd >= 0 && sentenceEnd < question.length - 1) {
    return question.slice(0, sentenceEnd + 1).trim();
  }
  return question;
}

/** 文の終わりの記号の位置。URL の中の「.」「?」「!」は文の終わりにしない */
function sentenceEndOutsideUrls(text: string): number {
  for (const piece of splitBareUrls(text)) {
    if (piece.kind === "url") continue;
    const at = piece.text.search(/[。．.？?！!]/);
    if (at >= 0) return piece.start + at;
  }
  return -1;
}

export interface DecisionOption {
  /** 画面に出す文（おすすめの印を除いたもの） */
  label: string;
  /** answer として送る文（label と同じ） */
  text: string;
  recommended: boolean;
}

const RECOMMENDED_SUFFIX = "（おすすめ）";

/** CN-29: 選択肢の末尾の「（おすすめ）」を印として分け、送る文からは除く */
export function parseDecisionOption(raw: string): DecisionOption {
  const trimmed = raw.trim();
  if (trimmed.endsWith(RECOMMENDED_SUFFIX)) {
    return {
      label: trimmed.slice(0, -RECOMMENDED_SUFFIX.length).trim(),
      text: trimmed.slice(0, -RECOMMENDED_SUFFIX.length).trim(),
      recommended: true,
    };
  }
  return { label: trimmed, text: trimmed, recommended: false };
}
