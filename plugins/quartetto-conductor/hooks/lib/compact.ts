// 文脈が大きくなったら、ターンの切れ目で同じセッションのまま縮める ($.session.compact、/compact と同じ処理)
import type { Caps } from "./caps.js";
import { state } from "./state.js";
import { enqueue, flushWake } from "./wake-queue.js";
import { resumeLines } from "./wake.js";

/** 直近の応答が読んだ入力がこれを超えたら縮める。Conductor の使用量は呼び出しごとに読み直す文脈の大きさで決まるので小さく保つ */
export const COMPACT_THRESHOLD_TOKENS = 80_000;
/** ターンの終わりの直後はまだターンの中と見なされて reject されるので、間を置いてやり直す */
export const COMPACT_RETRY_MS = 3_000;
export const COMPACT_MAX_ATTEMPTS = 5;
export const LATER_HEADING = "## 後でやること";

export const COMPACT_INSTRUCTIONS = [
  "Quartetto の Conductor の会話を縮める。",
  "残すもの: 人間との約束と未返事の発言、進めているタスク・lease・PR とそれぞれの次の手、決まった方針と人間の訂正。",
  "Hub の状態（タスク・lease・agenda・いまの状態のまとめ）は縮めた後に mod が取り直して渡すので、細かく写さなくてよい。",
  "縮める前に、Hub にまだ書いていない決定・約束・人間の訂正から確定した教訓 (lesson) があれば、先に qt_memory_add などで Hub へ書くこと (書かないものは qt_memory_add の説明のとおり)。書かずに縮めると失われる。",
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

/** turn.step の結果の usage から、直近の応答の入力を控える。サブエージェントの段 (agentId あり) は数えない */
export function recordStepUsage(
  agentId: string | undefined,
  usage:
    | {
        input_tokens?: number;
        cache_creation_input_tokens?: number;
        cache_read_input_tokens?: number;
      }
    | null
    | undefined,
): void {
  if (agentId || !usage) return;
  state.lastInputTokens =
    (usage.input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0);
}

/** headless (-p / SDK) のセッションでは $.session.compact が使えない。縮めるには $.command.run で /compact を走らせる (prompt.submit は / で始まる文を断る) */
export const HEADLESS_RE = /not available in a headless/i;
/** 次のターンが始まっていて断られたときは、そのターンの終わりにまた縮めに行くので知らせない */
export const TURN_RUNNING_RE = /a turn is running/i;

/** 走らせた /compact がまだ走り終わっていない (10分たって来なければ諦めて、また送れるようにする) */
function promptInFlight(): boolean {
  return state.compactPromptSentAt !== null && Date.now() - state.compactPromptSentAt < 600_000;
}

/** $.command.run で /compact を走らせる。走り終わる (session.compact のフックが来る) まで二重に走らせない */
async function compactByCommand(caps: Caps, tokens: number): Promise<CompactResult> {
  if (!caps.commandRun) {
    await noticeOnce(caps, "failed", "文脈を縮められませんでした (headless で command.run が無い)");
    return { compacted: false, reason: "failed: no command.run" };
  }
  state.compactPromptSentAt = Date.now();
  state.compactTokensBefore = tokens;
  const drop = await caps
    .commandRun("compact", COMPACT_INSTRUCTIONS)
    .then(() => null)
    .catch((e: unknown) => String(e));
  if (drop) {
    state.compactPromptSentAt = null;
    await noticeOnce(
      caps,
      "failed",
      `文脈を縮められませんでした (/compact を走らせられず): ${drop}`,
    );
    return { compacted: false, reason: `failed: ${drop}` };
  }
  return { compacted: false, reason: "command_run" };
}

/** 縮めた後の起こし (Hub の状態と後でやること) を控え、次の起こしでまとめを全部出す */
export async function enqueueResume(
  caps: Caps,
  hubUrl: string,
  r: { tokensBefore?: number; tokensAfter?: number; texts: string[] },
): Promise<void> {
  state.lastInputTokens = null;
  const k = (n: number) => `${Math.round(n / 1000)}k`;
  const before = r.tokensBefore !== undefined ? k(r.tokensBefore) : "";
  const after = r.tokensAfter !== undefined ? `→${k(r.tokensAfter)}` : "";
  const size = before || after ? `文脈が ${before}${after} トークンになったので、` : "文脈を、";
  const { lines } = await resumeLines(
    caps,
    hubUrl,
    `${size}同じセッションのまま縮めました。続きを進めてください`,
  );
  const later = laterLines(r.texts);
  if (later.length > 0) {
    lines.splice(1, 0, "  縮める前に残した「後でやること」：", ...later.map((l) => `  ${l}`));
  }
  enqueue(
    {
      kind: "compact",
      ref: "session",
      action: "compact",
      category: "attention",
      text: lines.join("\n"),
    },
    Date.now(),
  );
  state.wakeQueue.fullBriefNext = true;
}

/** session.compact のフック (メインのループ) が縮め終えたときに呼ぶ。mod 自身が $.session.compact で縮めている最中は maybeCompact が渡すので何もしない */
export async function onSessionCompacted(
  caps: Caps,
  hubUrl: string,
  r: { skip?: string; tokensBefore?: number; tokensAfter?: number; texts: string[] },
): Promise<void> {
  state.compactPromptSentAt = null;
  const tokensBefore =
    r.tokensBefore ?? state.compactTokensBefore ?? state.lastInputTokens ?? undefined;
  state.compactTokensBefore = null;
  if (r.skip !== undefined) return;
  state.wakeQueue.fullBriefNext = true;
  if (state.compacting) return;
  await enqueueResume(caps, hubUrl, { ...r, tokensBefore });
}

/** 圧縮できない理由を Conductor の起こしのお知らせとして1回だけ出す。同じ理由が続くときは繰り返さない */
async function noticeOnce(caps: Caps, reason: string, text: string): Promise<void> {
  await caps.uiLog(`quartetto: ${text}`);
  if (state.compactNoticeReason === reason) return;
  state.compactNoticeReason = reason;
  enqueue(
    { kind: "compact", ref: "session", action: `notice-${reason}`, category: "info", text },
    Date.now(),
  );
}

/** ターンの終わりに呼ぶ。文脈が閾値を超えていれば縮め、最初の発言に Hub の状態と後でやることを添える */
export async function maybeCompact(
  caps: Caps,
  hubUrl: string,
  options: { threshold?: number } = {},
): Promise<CompactResult> {
  if (!caps.sessionContextTokens || !caps.sessionCompact) {
    return { compacted: false, reason: "unsupported" };
  }
  if (state.compacting || promptInFlight()) return { compacted: false, reason: "compacting" };
  // 状態行が無い (remote-control) と context.tokens は空なので、直近の応答の入力で代える
  const tokens = (await caps.sessionContextTokens().catch(() => null)) ?? state.lastInputTokens;
  if (tokens === null) {
    await noticeOnce(
      caps,
      "unmeasurable",
      "文脈の大きさを測れないため、自動で縮められません (context.tokens も turn.step の usage も空)",
    );
    return { compacted: false, reason: "unmeasurable" };
  }
  if (tokens <= (options.threshold ?? COMPACT_THRESHOLD_TOKENS)) {
    state.compactNoticeReason = null;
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
        if (HEADLESS_RE.test(lastError)) return await compactByCommand(caps, tokens);
        if (attempt < COMPACT_MAX_ATTEMPTS && caps.clockSleep)
          await caps.clockSleep(COMPACT_RETRY_MS);
        else break;
      }
    }
    if (!outcome && TURN_RUNNING_RE.test(lastError)) {
      return { compacted: false, reason: "turn_running" };
    }
    if (!outcome) {
      await noticeOnce(caps, "failed", `文脈を縮められませんでした: ${lastError}`);
      return { compacted: false, reason: `failed: ${lastError}` };
    }
    if (outcome.skip) {
      await noticeOnce(caps, "skip", `文脈を縮めるのが止められました (skip: ${outcome.skip})`);
      return { compacted: false, reason: `skip: ${outcome.skip}` };
    }
    state.compactNoticeReason = null;
    await enqueueResume(caps, hubUrl, { tokensBefore: tokens, ...outcome });
    const now = Date.now();
    state.compacting = false;
    await flushWake(caps, hubUrl, { now, trigger: "compact" });
    return { compacted: true, tokensBefore: tokens, tokensAfter: outcome.tokensAfter };
  } finally {
    state.compacting = false;
  }
}
