import { pressedPermissionApproval } from "@quartetto/core/pure/permission-approval";
import { describe, expect, it } from "vitest";
import { bypassCandidates, manualApproveCandidates } from "../src/approve-choice.js";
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
      "MuseにSSH経由でgithubに接続することを許可しますか？ 「常に許可」はポート22のgithubのみを対象とします。\n一度だけ許可\nこのサイトで常に許可\n許可しない";
    expect(manualApproveCandidates(card)).toEqual([{ part: "このサイトで常に許可", exact: true }]);
    expect(pressedButton(card, BUTTONS)).toBe("このサイトで常に許可");
    // 実カードの全文 (後ろに説明の文が続く形) でも同じ
    const full =
      "MuseにSSH経由でgithubに接続することを許可しますか？ 「常に許可」はポート22のgithubのみを対象とします。 MuseはGitHubに接続してリポジトリ操作を行いたいと考えています。. このタスクはサイドチャット「Console 画面比較画像を作成」から来ています。 詳細を見る 一度だけ許可 このサイトで常に許可 許可しない";
    expect(pressedButton(full, BUTTONS)).toBe("このサイトで常に許可");
    // 見出しと説明が改行で分かれていても同じ
    const split =
      "MuseにSSH経由でgithubに接続することを許可しますか？\n「常に許可」はポート22のgithubのみを対象とします。\n一度だけ許可\nこのサイトで常に許可\n許可しない";
    expect(pressedButton(split, BUTTONS)).toBe("このサイトで常に許可");
  });

  it("表に合わないカードは今どおり一度だけ許可を押す", () => {
    for (const card of [
      "MuseにCloudflareでexecuteを実行することを許可しますか？\n一度だけ許可\nこのサイトで常に許可\n許可しない",
      "MuseにSSH経由でexample.comに接続することを許可しますか？ 「常に許可」はポート22のexample.comのみを対象とします。\n一度だけ許可\nこのサイトで常に許可\n許可しない",
      "MuseにSSH経由でgithubに接続することを許可しますか？ 「常に許可」はポート443のgithubのみを対象とします。\n一度だけ許可\nこのサイトで常に許可\n許可しない",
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

describe("押した結果に載せるカードの種類とボタン", () => {
  it("SSH github:22 を手動の approve で押す例は、表の項目名と常に許可を返す", () => {
    const card =
      "MuseにSSH経由でgithubに接続することを許可しますか？ 「常に許可」はポート22のgithubのみを対象とします。\n一度だけ許可\nこのサイトで常に許可\n許可しない";
    // 手動の approve は表で選んだボタンを記録する。
    expect(pressedPermissionApproval(card, "このサイトで常に許可")).toEqual({
      card_kind: "ssh-github-port-22",
      button: "このサイトで常に許可",
    });
  });

  it("表に無いカードを --auto-approve なしで押す例は、本文の先頭と一度だけ許可を返す", () => {
    const card =
      "MuseにCloudflareでexecuteを実行することを許可しますか？\n一度だけ許可\nこのサイトで常に許可\n許可しない";
    const button = pressedButton(card, BUTTONS);
    expect(button).toBe("一度だけ許可");
    expect(pressedPermissionApproval(card, button ?? "")).toEqual({
      card_kind:
        "MuseにCloudflareでexecuteを実行することを許可しますか？ 一度だけ許可 このサイトで常に許可 許可しない",
      button: "一度だけ許可",
    });
  });
});

describe("Worker の許可バイパス", () => {
  it.each([
    [["一度だけ許可", "このサイトで常に許可", "許可しない"], "一度だけ許可"],
    [["常に許可", "このタスクに許可", "許可しない"], "このタスクに許可"],
    [["このサイトで常に許可", "許可", "許可しない"], "許可"],
    [["このサイトで常に許可", "許可しない"], "このサイトで常に許可"],
    [["常に許可", "許可しない"], "常に許可"],
    [["このタスクに許可", "許可しない"], "このタスクに許可"],
    [["一度だけ許可", "許可しない"], "一度だけ許可"],
    [["Always allow", "Allow once", "Deny"], "Allow once"],
    [["Always Allow", "Allow for this task", "Deny"], "Allow for this task"],
    [["Always allow", "Deny"], "Always allow"],
    [["許可しない", "承認しない"], undefined],
  ] as const)("候補 %j から %s を選ぶ", (labels, expected) => {
    expect(
      bypassCandidates.find((c) => labels.some((l) => buttonLabelMatches(l, c.part, c.exact)))
        ?.part,
    ).toBe(expected);
  });
});
