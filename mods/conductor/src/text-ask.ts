// 人間への判断は判断のカード、人の手の作業はタスクの waiting_on: human だけで出す (CLAUDE.md)。ターンの文で求めたのにどちらも無ければ、次の起こしで直させる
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

/** 人の手の作業 (実機で見る・押す・済んだと伝える等) を文で頼んだ・待っている言い回し */
const WORK_PATTERNS = [
  /(て|で)(いただく|もらう|くださる)の?を(お)?待(って|ち)/,
  /(て|で)いただく(よう|ように)(お願い|頼み)/,
  /かを?(見|確かめ|試し|調べ)て(ください|いただけ|いただきたい|ほしい)/,
  /(ご確認|ご返事|お返事|ご連絡|ご報告)を?(お)?待ち/,
  /(一言|ひとこと)(ください|いただけ)/,
  /と(言|伝え)って(ください|いただけ)/,
];

/** おすすめの案で進めたときの添え書き (CLAUDE.md の「別の案がよければ言ってほしい」) は聞いたことにしない */
const ALLOWED = /別の案[^。\n]{0,12}よければ[^。\n]*/g;

export type TextAsk = { kind: "judgment" | "work"; hit: string };

/** 「答えを待っている許可のカードもありません」のように、言い回しが後の名詞を修飾し、その名詞が無いと打ち消す文は求めていない */
const NEGATED_NOUN_TAIL =
  /^(?:[\p{Script=Han}\p{Script=Katakana}A-Za-z0-9]|もの|こと)[^。、\n]*?[もは](ありません|ない|無い|いません)/u;

/** 「Muse は返事を待っているという報告を出した」のように、ほかの者の様子を伝える文は求めていない */
const REPORTED_TAIL = /^と(いう|いった|の|書|報告)/;

function firstHit(text: string, patterns: readonly RegExp[]): string | null {
  for (const re of patterns) {
    for (const m of text.matchAll(new RegExp(re.source, `${re.flags}g`))) {
      const tail = text.slice(m.index + m[0].length);
      if (!NEGATED_NOUN_TAIL.test(tail) && !REPORTED_TAIL.test(tail)) return m[0];
    }
  }
  return null;
}

/** ターンの文から、人間に判断か作業を求めた言い回しを返す。無ければ null。「」と `` の中は引用なので見ない */
export function findTextAsk(answer: string): TextAsk | null {
  const text = answer
    .replace(/「[^「」\n]*」/g, "")
    .replace(/`[^`\n]*`/g, "")
    .replace(ALLOWED, "");
  const judgment = firstHit(text, ASK_PATTERNS);
  if (judgment) return { kind: "judgment", hit: judgment };
  const work = firstHit(text, WORK_PATTERNS);
  return work ? { kind: "work", hit: work } : null;
}

/** 判断や作業を文で求め、それを受ける開いたカードか人間待ちのタスクが無ければ、要対応として起こしに積む */
export async function checkTextAsk(
  caps: Pick<Caps, "fetch">,
  hubUrl: string,
  answer: string | undefined,
  turnId: string | undefined,
  now: number = Date.now(),
): Promise<boolean> {
  const ask = answer ? findTextAsk(answer) : null;
  if (!ask) return false;
  const out = (await hubGet(caps.fetch, hubUrl, "/v1/agenda", { status: "open" })) as {
    items?: { kind: string }[];
  };
  if ((out.items ?? []).some((a) => a.kind === "question_to_human")) return false;
  // 作業は判断のカードで出しても答えを受けられるので、カードか人間待ちのタスクのどちらかがあればよい
  if (ask.kind === "work") {
    const tasks = (await hubGet(caps.fetch, hubUrl, "/v1/tasks", { status: "waiting" })) as {
      items?: { data?: Record<string, unknown> | null }[];
    };
    if ((tasks.items ?? []).some((t) => t.data?.waiting_on === "human")) return false;
  }
  const text =
    ask.kind === "judgment"
      ? `ターンの文で人間に判断を求めました（${ask.hit}）が、開いた判断のカードがありません。判断は qt_agenda_add（kind: question_to_human）で出し、おすすめがあるものは聞かずに進めて報告してください`
      : `ターンの文で人間の作業を求めたか待っています（${ask.hit}）が、開いた判断のカードも人間待ちのタスクもありません。人の手の作業は qt_task_update の data.waiting_on: human（human_action・why_human）で出すか、答えを受ける判断のカードで出してください`;
  return enqueue(
    {
      kind: "conductor",
      ref: "text-ask",
      action: "ask",
      category: "attention",
      text,
      dedupe: `text-ask:${turnId ?? now}`,
    },
    now,
  );
}
