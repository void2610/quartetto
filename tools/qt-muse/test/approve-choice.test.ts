import { describe, expect, it } from "vitest";
import { manualApproveCandidates } from "../src/approve-choice.js";
import { buttonLabelMatches } from "../src/state.js";

/** カードのボタンの並びから、候補の順に最初に合うものを押すものとして選ぶ */
function pressedButton(cardText: string, labels: readonly string[]): string | null {
  for (const { part, exact } of manualApproveCandidates(cardText)) {
    const label = labels.find((l) => buttonLabelMatches(l, part, exact));
    if (label) return label;
  }
  return null;
}

const BUTTONS = ["一度だけ許可", "このサイトで常に許可", "許可しない"] as const;

describe("手動の approve で押すボタン", () => {
  it("表に合う SSH github:22 のカードは「このサイトで常に許可」を押す", () => {
    const card =
      "Muse に SSH 経由で github に接続することを許可しますか？（「常に許可」はポート 22 の github のみを対象とします）\n一度だけ許可\nこのサイトで常に許可\n許可しない";
    expect(manualApproveCandidates(card)).toEqual([{ part: "このサイトで常に許可", exact: true }]);
    expect(pressedButton(card, BUTTONS)).toBe("このサイトで常に許可");
    // 見出しと説明が改行で分かれていても同じ
    const split =
      "Muse に SSH 経由で github に接続することを許可しますか？\n（「常に許可」はポート 22 の github のみを対象とします）\n一度だけ許可\nこのサイトで常に許可\n許可しない";
    expect(pressedButton(split, BUTTONS)).toBe("このサイトで常に許可");
  });

  it("表に合わないカードは今どおり一度だけ許可を押す", () => {
    for (const card of [
      "Muse に Cloudflare で execute を実行することを許可しますか？\n一度だけ許可\nこのサイトで常に許可\n許可しない",
      "Muse に SSH 経由で example.com に接続することを許可しますか？（「常に許可」はポート 22 の example.com のみを対象とします）\n一度だけ許可\nこのサイトで常に許可\n許可しない",
      "Muse に SSH 経由で github に接続することを許可しますか？（「常に許可」はポート 443 の github のみを対象とします）\n一度だけ許可\nこのサイトで常に許可\n許可しない",
    ]) {
      expect(manualApproveCandidates(card).map((c) => c.part)).not.toContain(
        "このサイトで常に許可",
      );
      expect(pressedButton(card, BUTTONS)).toBe("一度だけ許可");
    }
    // カードの文が読めないときも、常に許可は候補に入れない
    expect(manualApproveCandidates(null).map((c) => c.part)).not.toContain("このサイトで常に許可");
  });
});
