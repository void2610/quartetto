import { describe, expect, it } from "vitest";
import { prReviewStatus, sortForReview } from "../src/pure/pr-review.js";

const pr = (
  state: string | null,
  data: Record<string, unknown> = {},
  updated_at = "2026-12-03T00:00:00Z",
) => ({
  state,
  data,
  updated_at,
});

describe("レビュー待ちの PR の状態", () => {
  it("マージ済み・閉じた PR は出さない", () => {
    expect(prReviewStatus(pr("merged"))).toBeNull();
    expect(prReviewStatus(pr("closed"))).toBeNull();
  });

  it("下書き・変更依頼・CI 失敗・実行中・マージ可・CI なしを見分ける", () => {
    expect(prReviewStatus(pr("open", { draft: true, ci: "passed" }))).toBe("draft");
    expect(prReviewStatus(pr("changes_requested", { ci: "passed" }))).toBe("changes");
    expect(prReviewStatus(pr("ci_failing"))).toBe("fail");
    expect(prReviewStatus(pr("open", { ci: "failed" }))).toBe("fail");
    expect(prReviewStatus(pr("open", { ci: "pending" }))).toBe("running");
    expect(prReviewStatus(pr("open", { ci: "passed" }))).toBe("ok");
    expect(prReviewStatus(pr("approved"))).toBe("ok");
    expect(prReviewStatus(pr("open"))).toBe("none");
  });

  it("並びはマージ可を先頭に状態の順、同じ状態の中は新しい順", () => {
    const sorted = sortForReview([
      { ...pr("open"), updated_at: "2026-12-03T01:00:00Z", id: "none" },
      { ...pr("open", { ci: "passed" }), updated_at: "2026-12-01T00:00:00Z", id: "ok-old" },
      { ...pr("merged"), id: "merged" },
      { ...pr("open", { ci: "passed" }), updated_at: "2026-12-02T00:00:00Z", id: "ok-new" },
      { ...pr("ci_failing"), id: "fail" },
    ]);
    expect(sorted.map((x) => x.pr.id)).toEqual(["ok-new", "ok-old", "fail", "none"]);
  });
});
