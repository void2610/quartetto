import { describe, expect, it } from "vitest";
import { MemoryReviewAnswerError, planMemoryReviewAnswer } from "../src/pure/memory-review.js";

const conflict = {
  kind: "conflict" as const,
  memory_ids: ["mem_old", "mem_new"],
  proposal: "まとめ",
};
const overlap = {
  kind: "overlap" as const,
  memory_ids: ["mem_a", "mem_b", "mem_c"],
  proposal: "1つに",
};
const empty = { kind: "empty" as const, memory_ids: ["mem_x", "mem_y"], proposal: null };

describe("記憶の見直しの答えから決まる直し", () => {
  it("食い違いは新しい方・古い方・まとめ直し・残すで直し方が変わる", () => {
    expect(planMemoryReviewAnswer(conflict, { choice: "newer" })).toMatchObject({
      supersede: ["mem_old"],
      link: [{ id: "mem_new", supersedes: "mem_old" }],
      status: "applied",
    });
    expect(planMemoryReviewAnswer(conflict, { choice: "older" })).toMatchObject({
      supersede: ["mem_new"],
      link: [{ id: "mem_old", supersedes: "mem_new" }],
    });
    expect(planMemoryReviewAnswer(conflict, { choice: "merge" })).toMatchObject({
      create: { content: "まとめ", from: "mem_new", supersedes: "mem_new" },
      supersede: ["mem_old", "mem_new"],
    });
    expect(planMemoryReviewAnswer(conflict, { choice: "keep" })).toMatchObject({
      create: null,
      supersede: [],
      remove: [],
      status: "applied",
    });
  });

  it("重なりと中身の分からない記録は、チェックで選んだものだけを直す", () => {
    expect(
      planMemoryReviewAnswer(overlap, { choice: "merge", selected_ids: ["mem_a", "mem_c"] }),
    ).toMatchObject({ create: { content: "1つに", from: "mem_c" }, supersede: ["mem_a", "mem_c"] });
    expect(
      planMemoryReviewAnswer(empty, { choice: "delete", selected_ids: ["mem_y"] }),
    ).toMatchObject({ remove: ["mem_y"] });
    // 対象に無い ID は選べない
    expect(() =>
      planMemoryReviewAnswer(empty, { choice: "delete", selected_ids: ["mem_other"] }),
    ).toThrow(MemoryReviewAnswerError);
  });

  it("自分で書くは指示が要り、整理役を待つ", () => {
    expect(
      planMemoryReviewAnswer(conflict, { choice: "free", instruction: "両方古い" }),
    ).toMatchObject({ status: "answered", create: null, supersede: [] });
    expect(() => planMemoryReviewAnswer(conflict, { choice: "free", instruction: " " })).toThrow(
      MemoryReviewAnswerError,
    );
  });

  it("種類に無い選択肢は断る", () => {
    expect(() => planMemoryReviewAnswer(empty, { choice: "newer" })).toThrow(
      MemoryReviewAnswerError,
    );
  });
});
