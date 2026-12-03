// 作業パネルのレビュー待ちの行の状態。PR の state と、webhook で覚えた CI・下書きから決める (docs/design/console/PanelStatusIcons.dc.html)

export type PrReviewStatus = "ok" | "running" | "changes" | "fail" | "draft" | "none";

/** 一覧の並び順。人間がすぐマージできるものを先頭にする */
export const PR_REVIEW_ORDER: readonly PrReviewStatus[] = [
  "ok",
  "running",
  "changes",
  "fail",
  "draft",
  "none",
];

/** アイコンの説明と読み上げに使う名前。画面には文字で出さない */
export const PR_REVIEW_LABELS: Record<PrReviewStatus, string> = {
  ok: "マージ可",
  running: "CI 実行中",
  changes: "変更依頼",
  fail: "CI 失敗",
  draft: "下書き",
  none: "CI なし",
};

export interface PrReviewInput {
  state: string | null;
  data: Record<string, unknown>;
}

/** マージ済み・閉じた PR はレビュー待ちに出さないので null */
export function prReviewStatus(pr: PrReviewInput): PrReviewStatus | null {
  if (pr.state === "merged" || pr.state === "closed") return null;
  if (pr.data.draft === true) return "draft";
  if (pr.state === "changes_requested") return "changes";
  if (pr.state === "ci_failing" || pr.data.ci === "failed") return "fail";
  if (pr.data.ci === "pending") return "running";
  // レビューの承認は作った本人には付けられず、付いてもマージ可と同じ扱い
  if (pr.data.ci === "passed" || pr.state === "approved") return "ok";
  return "none";
}

/** レビュー待ちの並び (状態の順、同じ状態の中は新しい順) */
export function sortForReview<T extends PrReviewInput & { updated_at: string }>(
  prs: readonly T[],
): { pr: T; status: PrReviewStatus }[] {
  return prs
    .map((pr) => ({ pr, status: prReviewStatus(pr) }))
    .filter((x): x is { pr: T; status: PrReviewStatus } => x.status !== null)
    .sort(
      (a, b) =>
        PR_REVIEW_ORDER.indexOf(a.status) - PR_REVIEW_ORDER.indexOf(b.status) ||
        b.pr.updated_at.localeCompare(a.pr.updated_at),
    );
}
