const MAX = 80;
const bareUrl = /^(?:[\p{L}\s]{0,12}[:：]\s*)?<?https?:\/\/\S+>?$/u;
// 「何をしないか」や返し方だけの文は、作業の名前にならない
const constraint =
  /^(?:読み取り(?:だけ|のみ|専用)|注意|前提|制約)|(?:しない|せず|禁止|触らない|変えない|作らない|起動しない)(?:で(?:ください)?|こと|でください)?$|しないでください$|(?:応答|返答|返事).*返して(?:ください)?$/u;
const heading = /^(?:目的|概要|背景|依頼|やること|作業|タスク|goal|task|purpose)\s*[:：]?$/iu;

const clean = (line: string) =>
  line
    .replace(/^\s*(?:#{1,6}|[-*・]|\d+[.)、])\s+/u, "")
    .replace(/[*`]/g, "")
    .trim();

/** 依頼文から、一覧に出すタスクの名前を作る。URL・見出し・注意書きの行は飛ばす */
export function taskTitleOf(goal: string): string {
  const lines = goal.split("\n").map(clean).filter(Boolean);
  for (const line of lines) {
    if (bareUrl.test(line) || heading.test(line)) continue;
    for (const part of line.split(/(?<=。)|(?<=[.!?])\s+/u)) {
      const sentence = part.trim().replace(/。$/u, "");
      if (sentence && !constraint.test(sentence)) return sentence.slice(0, MAX);
    }
  }
  return (lines[0] ?? "").slice(0, MAX);
}

/** 依頼文の1行目をそのまま名前にしていたタスクだけ、読める名前に直す。付け直した名前は変えない */
export function shownTaskTitle(title: string, goal: unknown): string {
  if (typeof goal !== "string" || title !== (goal.split("\n")[0] ?? "").slice(0, MAX)) return title;
  return taskTitleOf(goal) || title;
}
