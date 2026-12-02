// 文脈が大きくなったら、ターンの切れ目で同じセッションのまま縮める ($.session.compact、/compact と同じ処理)
import type { Caps } from "./caps.js";
import { state } from "./state.js";
import { enqueue, flushWake } from "./wake-queue.js";
import { resumeLines } from "./wake.js";

/** 直近の応答が読んだ入力がこれを超えたら縮める */
export const COMPACT_THRESHOLD_TOKENS = 150_000;
/** ターンの終わりの直後はまだターンの中と見なされて reject されるので、間を置いてやり直す */
export const COMPACT_RETRY_MS = 3_000;
export const COMPACT_MAX_ATTEMPTS = 5;
export const LATER_HEADING = "## 後でやること";

export const COMPACT_INSTRUCTIONS = [
  "Quartetto の Conductor の会話を縮める。",
  "残すもの: 人間との約束と未返事の発言、進めているタスク・lease・PR とそれぞれの次の手、決まった方針と人間の訂正。",
  "Hub の状態（タスク・lease・agenda・いまの状態のまとめ）は縮めた後に mod が取り直して渡すので、細かく写さなくてよい。",
  "縮める前に、Hub にまだ書いていない決定・約束・人間の訂正から確定した教訓 (lesson) があれば、先に qt_memory_add などで Hub へ書くこと。書かずに縮めると失われる。",
  `最後に「${LATER_HEADING}」の見出しを置き、縮めた後に確かめること・続けることを「- 」の箇条書きで書く（無ければ「- なし」）。`,
].join("\n");

/** 縮めた後の会話から「後でやること」の箇条書きを取り出す。見つからなければ空 */
export function laterLines(texts: readonly string[]): string[] {
  for (const text of [...texts].reverse()) {
    const at = text.lastIndexOf(LATER_HEADING);
    if (at < 0) continue;
    const out: string[] = [];
    for (const line of text.slice(at + LATER_HEADING.length).split("\n")) {
      if (/^#{1,6}\s/.test(line.trim())) break;
      if (line.trim()) out.push(line.trimEnd());
    }
    return out;
  }
  return [];
}

export type CompactResult =
  | { compacted: true; tokensBefore: number; tokensAfter?: number }
  | { compacted: false; reason: string };

/** ターンの終わりに呼ぶ。文脈が閾値を超えていれば縮め、最初の発言に Hub の状態と後でやることを添える */
export async function maybeCompact(
  caps: Caps,
  hubUrl: string,
  options: { threshold?: number } = {},
): Promise<CompactResult> {
  if (!caps.sessionContextTokens || !caps.sessionCompact) {
    return { compacted: false, reason: "unsupported" };
  }
  if (state.compacting) return { compacted: false, reason: "compacting" };
  const tokens = await caps.sessionContextTokens().catch(() => null);
  if (tokens === null || tokens <= (options.threshold ?? COMPACT_THRESHOLD_TOKENS)) {
    return { compacted: false, reason: "below_threshold" };
  }
  state.compacting = true;
  try {
    let outcome: Awaited<ReturnType<NonNullable<Caps["sessionCompact"]>>> | null = null;
    let lastError = "";
    for (let attempt = 1; attempt <= COMPACT_MAX_ATTEMPTS && !outcome; attempt++) {
      try {
        outcome = await caps.sessionCompact(COMPACT_INSTRUCTIONS);
      } catch (e) {
        lastError = String(e);
        if (attempt < COMPACT_MAX_ATTEMPTS && caps.clockSleep)
          await caps.clockSleep(COMPACT_RETRY_MS);
        else break;
      }
    }
    if (!outcome) {
      await caps.uiLog(`quartetto: 文脈を縮められませんでした: ${lastError}`);
      return { compacted: false, reason: `failed: ${lastError}` };
    }
    if (outcome.skip) return { compacted: false, reason: `skip: ${outcome.skip}` };
    const k = (n: number) => `${Math.round(n / 1000)}k`;
    const after = outcome.tokensAfter !== undefined ? `→${k(outcome.tokensAfter)}` : "";
    const { lines } = await resumeLines(
      caps,
      hubUrl,
      `文脈が ${k(tokens)}${after} トークンになったので、同じセッションのまま縮めました。続きを進めてください`,
    );
    const later = laterLines(outcome.texts);
    if (later.length > 0) {
      lines.splice(1, 0, "  縮める前に残した「後でやること」：", ...later.map((l) => `  ${l}`));
    }
    const now = Date.now();
    enqueue(
      {
        kind: "compact",
        ref: "session",
        action: "compact",
        category: "attention",
        text: lines.join("\n"),
      },
      now,
    );
    state.wakeQueue.fullBriefNext = true;
    state.compacting = false;
    await flushWake(caps, hubUrl, { now, trigger: "compact" });
    return { compacted: true, tokensBefore: tokens, tokensAfter: outcome.tokensAfter };
  } finally {
    state.compacting = false;
  }
}
