// 人間への判断は判断のカードだけで出す (CLAUDE.md)。ターンの文で判断を求めたのにカードが1枚も無ければ、次の起こしで直させる
import type { Caps } from "./caps.js";
import { hubGet } from "./hub-client.js";
import { enqueue } from "./wake-queue.js";

const ASK_PATTERNS = [
  /(言|おっしゃ)って(いただけ|くだされ)れば/,
  /て(も)?(よい|いい|よろしい)(です|でしょう)か/,
  /よろしいですか/,
  /どちら(に|が|を)(しますか|よいですか|いいですか)/,
  /どうしますか/,
  /(ご)?判断(を)?ください/,
  /(選|決め)んでください|決めてください/,
  /(返事|判断|合意|答え)を待って(いる|います)/,
];

/** おすすめの案で進めたときの添え書き (CLAUDE.md の「別の案がよければ言ってほしい」) は聞いたことにしない */
const ALLOWED = /別の案[^。\n]{0,12}よければ[^。\n]*/g;

/** ターンの文から、人間に判断を求めた言い回しを返す。無ければ null。「」と `` の中は引用なので見ない */
export function findTextAsk(answer: string): string | null {
  const text = answer
    .replace(/「[^「」\n]*」/g, "")
    .replace(/`[^`\n]*`/g, "")
    .replace(ALLOWED, "");
  for (const re of ASK_PATTERNS) {
    const m = re.exec(text);
    if (m) return m[0];
  }
  return null;
}

/** 判断を文で求め、開いた判断のカードが1枚も無ければ、要対応として起こしに積む */
export async function checkTextAsk(
  caps: Pick<Caps, "fetch">,
  hubUrl: string,
  answer: string | undefined,
  turnId: string | undefined,
  now: number = Date.now(),
): Promise<boolean> {
  const hit = answer ? findTextAsk(answer) : null;
  if (!hit) return false;
  const out = (await hubGet(caps.fetch, hubUrl, "/v1/agenda", { status: "open" })) as {
    items?: { kind: string }[];
  };
  if ((out.items ?? []).some((a) => a.kind === "question_to_human")) return false;
  return enqueue(
    {
      kind: "conductor",
      ref: "text-ask",
      action: "ask",
      category: "attention",
      text: `ターンの文で人間に判断を求めました（${hit}）が、開いた判断のカードがありません。判断は qt_agenda_add（kind: question_to_human）で出し、おすすめがあるものは聞かずに進めて報告してください`,
      dedupe: `text-ask:${turnId ?? now}`,
    },
    now,
  );
}
