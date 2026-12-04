// 記憶の見直しの答えから、Hub がその場で行う直しを決める (docs/design/memory-review.md)

/** 教訓・決定・好みの content の上限。事実以外は経緯を持たない一般の決まりとして短く保つ */
export const MEMORY_RULE_CONTENT_MAX = 120;

export type MemoryReviewKind = "conflict" | "overlap" | "empty" | "stale" | "instruction";
export type MemoryReviewStatus = "open" | "answered" | "applied" | "dismissed";

/** 種類ごとに選べる選択肢の鍵。free (自分で書く) はどれでも選べる */
export const MEMORY_REVIEW_CHOICES: Record<MemoryReviewKind, readonly string[]> = {
  conflict: ["newer", "older", "merge", "keep", "free"],
  overlap: ["merge", "keep", "free"],
  empty: ["delete", "keep", "free"],
  stale: ["delete", "keep", "free"],
  instruction: ["free"],
};

export interface MemoryReviewTarget {
  kind: MemoryReviewKind;
  /** conflict は古い・新しいの順の2件 */
  memory_ids: readonly string[];
  proposal: string | null;
}

export interface MemoryReviewAnswer {
  choice: string;
  instruction?: string | null;
  selected_ids?: readonly string[] | null;
}

/** 答えから決まる直し。Hub はこの順に行う */
export interface MemoryReviewPlan {
  /** 作る記憶 (proposal の文)。scope・kind は from の記憶から写す */
  create: { content: string; from: string; supersedes: string } | null;
  /** superseded にする記憶 */
  supersede: string[];
  /** deleted にする記憶 */
  remove: string[];
  /** 残す記憶に、置き換えた先 (supersedes) を書く組 */
  link: { id: string; supersedes: string }[];
  /** 直しの後の項目の状態。free は整理役を待つので answered */
  status: Extract<MemoryReviewStatus, "answered" | "applied">;
}

export class MemoryReviewAnswerError extends Error {}

function pickSelected(target: MemoryReviewTarget, answer: MemoryReviewAnswer): string[] {
  const selected = answer.selected_ids ?? target.memory_ids;
  const known = new Set(target.memory_ids);
  const out = selected.filter((id) => known.has(id));
  if (out.length === 0) throw new MemoryReviewAnswerError("selected_ids: 対象の記憶を1件以上選ぶ");
  return out;
}

/** 答えを、Hub が行う直しに変える。選べない答えは MemoryReviewAnswerError */
export function planMemoryReviewAnswer(
  target: MemoryReviewTarget,
  answer: MemoryReviewAnswer,
): MemoryReviewPlan {
  const choices = MEMORY_REVIEW_CHOICES[target.kind];
  if (!choices.includes(answer.choice)) {
    throw new MemoryReviewAnswerError(`choice: ${target.kind} では ${choices.join("・")} から選ぶ`);
  }
  const none: MemoryReviewPlan = {
    create: null,
    supersede: [],
    remove: [],
    link: [],
    status: "applied",
  };
  if (answer.choice === "free") {
    if (!answer.instruction?.trim()) {
      throw new MemoryReviewAnswerError("instruction: 自分で書くときは、整理役への指示を書く");
    }
    return { ...none, status: "answered" };
  }
  if (answer.choice === "keep") return none;

  if (target.kind === "conflict") {
    const [older, newer] = target.memory_ids;
    if (!older || !newer) throw new MemoryReviewAnswerError("memory_ids: 食い違いは2件で作る");
    if (answer.choice === "newer") {
      return { ...none, supersede: [older], link: [{ id: newer, supersedes: older }] };
    }
    if (answer.choice === "older") {
      return { ...none, supersede: [newer], link: [{ id: older, supersedes: newer }] };
    }
    // merge
    if (!target.proposal) throw new MemoryReviewAnswerError("proposal: まとめ直す文が無い");
    return {
      ...none,
      create: { content: target.proposal, from: newer, supersedes: newer },
      supersede: [older, newer],
    };
  }

  // stale の delete: 対象は1件で、選ぶものは無い
  if (target.kind === "stale") return { ...none, remove: [...target.memory_ids] };
  const selected = pickSelected(target, answer);
  if (target.kind === "overlap") {
    if (!target.proposal) throw new MemoryReviewAnswerError("proposal: まとめた文が無い");
    const last = selected[selected.length - 1] as string;
    return {
      ...none,
      create: { content: target.proposal, from: last, supersedes: last },
      supersede: selected,
    };
  }
  // empty の delete
  return { ...none, remove: selected };
}
