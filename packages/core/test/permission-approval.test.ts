import { describe, expect, it } from "vitest";
import {
  AUTO_PERMISSION_APPROVALS,
  autoPermissionApproval,
  pressedPermissionApproval,
} from "../src/pure/permission-approval.js";

// 実カードの求めの文そのもの (括弧なし・空白1つ・「。」で終わる)
const GITHUB_SSH =
  "MuseにSSH経由でgithubに接続することを許可しますか？ 「常に許可」はポート22のgithubのみを対象とします。";

describe("自動で押してよい承認の表", () => {
  it("github への SSH (ポート 22) の求めだけが、「このサイトで常に許可」を押す対象になる", () => {
    const card = `${GITHUB_SSH}\n一度だけ許可\nこのサイトで常に許可\n許可しない`;
    expect(autoPermissionApproval(card)).toEqual({
      id: "ssh-github-port-22",
      request: GITHUB_SSH,
      button: "このサイトで常に許可",
    });
    expect(AUTO_PERMISSION_APPROVALS).toHaveLength(1);
  });

  it("実カードの全文 (後ろに説明の文が続く形) が表に合う", () => {
    const card =
      "MuseにSSH経由でgithubに接続することを許可しますか？ 「常に許可」はポート22のgithubのみを対象とします。 MuseはGitHubに接続してリポジトリ操作を行いたいと考えています。. このタスクはサイドチャット「Console 画面比較画像を作成」から来ています。 詳細を見る 一度だけ許可 このサイトで常に許可 許可しない";
    expect(autoPermissionApproval(card)?.id).toBe("ssh-github-port-22");
  });

  it("空行で分かれた実カードの本文が表に合う", () => {
    const card =
      "MuseにSSH経由でgithubに接続することを許可しますか？\n\n「常に許可」はポート22のgithubのみを対象とします。\n\nMuseはGitHubに接続してリポジトリ操作を行いたいと考えています。. このタスクはサイドチャット「Console 画面比較画像を作成」から来ています。";
    expect(autoPermissionApproval(card)?.id).toBe("ssh-github-port-22");
  });

  it("双方向記号で包んだ実カードが表に合う", () => {
    const card =
      "Museに\u2068SSH\u2069経由で\u2068github\u2069に接続することを許可しますか？ 「常に許可」はポート\u206822\u2069の\u2068github\u2069のみを対象とします。 MuseはGitHubに接続してリポジトリ操作を行いたいと考えています。. このタスクはサイドチャット「\u2068Console 画面比較画像を作成\u2069」から来ています。 詳細を見る 一度だけ許可 このサイトで常に許可 許可しない";
    expect(autoPermissionApproval(card)?.id).toBe("ssh-github-port-22");
  });

  it("宛先とポートの間で改行が割れた本文が表に合う", () => {
    const split =
      "MuseにSSH経由でgithubに接続することを許可しますか？\n「常に許可」はポート\n22のgithubのみを対象とします。\nMuseはGitHubに接続します。\n一度だけ許可\nこのサイトで常に許可\n許可しない";
    expect(autoPermissionApproval(split)?.id).toBe("ssh-github-port-22");
    // 見出しの前に別の行があっても、連続する空白が混ざっても合う
    expect(
      autoPermissionApproval(
        "ブラウザーの承認リクエスト\n  MuseにSSH経由でgithubに接続することを許可しますか？\n\n「常に許可」はポート22のgithubのみを対象とします。\n一度だけ許可\n許可しない",
      )?.id,
    ).toBe("ssh-github-port-22");
  });

  it("改行で分かれていても、宛先かポートが違う本文は合わない", () => {
    for (const card of [
      "MuseにSSH経由でexample.comに接続することを許可しますか？\n「常に許可」はポート22のexample.comのみを対象とします。\n一度だけ許可\n許可しない",
      "MuseにSSH経由でgithubに接続することを許可しますか？\n「常に許可」はポート443のgithubのみを対象とします。\n一度だけ許可\n許可しない",
      // 説明の宛先だけが違う・ポートだけが違う形も合わない
      "MuseにSSH経由でgithubに接続することを許可しますか？\n「常に許可」はポート22のgithub.comのみを対象とします。",
      "MuseにSSH経由でgithubに接続することを許可しますか？\n「常に許可」はポート220のgithubのみを対象とします。",
    ]) {
      expect(autoPermissionApproval(card)).toBeNull();
    }
  });

  it("ポートや宛先に続きのあるカードは合わない", () => {
    for (const card of [
      // ポート 2222・宛先に続きのある形
      "MuseにSSH経由でgithubに接続することを許可しますか？ 「常に許可」はポート2222のgithubのみを対象とします。\n一度だけ許可\n許可しない",
      "MuseにSSH経由でgithub.com.example.netに接続することを許可しますか？ 「常に許可」はポート22のgithub.com.example.netのみを対象とします。\n一度だけ許可\n許可しない",
      "MuseにSSH経由でgithub.companyに接続することを許可しますか？ 「常に許可」はポート22のgithub.companyのみを対象とします。\n一度だけ許可\n許可しない",
    ]) {
      expect(autoPermissionApproval(card)).toBeNull();
    }
  });

  it("Cloudflare の execute など、表に無い求めは対象にならない", () => {
    for (const card of [
      "MuseにCloudflareでexecuteを実行することを許可しますか？\n一度だけ許可\nこのサイトで常に許可\n許可しない",
      "Museに\u2068api.cloudflare.com\u2069との情報共有を許可しますか？\n一度だけ許可\nこのサイトで常に許可\n許可しない",
      // 宛先・ポートが違う SSH は合わない
      "MuseにSSH経由でexample.comに接続することを許可しますか？ 「常に許可」はポート22のexample.comのみを対象とします。",
      "MuseにSSH経由でgithubに接続することを許可しますか？ 「常に許可」はポート443のgithubのみを対象とします。",
      "MuseにSSH経由でgithub.comに接続することを許可しますか？ 「常に許可」はポート22のgithub.comのみを対象とします。",
      // 説明の途中に求めの文が引用されていても、求めそのものではないので合わない
      `MuseにCloudflareでexecuteを実行することを許可しますか？ 前の求め: ${GITHUB_SSH}\n一度だけ許可\n許可しない`,
      `MuseにCloudflareでexecuteを実行することを許可しますか？\n前の求め: ${GITHUB_SSH}\n一度だけ許可\n許可しない`,
      "",
      null,
      undefined,
    ]) {
      expect(autoPermissionApproval(card)).toBeNull();
    }
  });
});

describe("押した許可カードの記録", () => {
  it("表に合えば行の名前と押したボタンを返す", () => {
    const card = `${GITHUB_SSH}\n一度だけ許可\nこのサイトで常に許可\n許可しない`;
    expect(pressedPermissionApproval(card, "このサイトで常に許可")).toEqual({
      card_kind: "ssh-github-port-22",
      button: "このサイトで常に許可",
    });
  });

  it("表に無ければカード本文の先頭と押したボタンを返す", () => {
    const card =
      "MuseにCloudflareでexecuteを実行することを許可しますか？\n一度だけ許可\nこのサイトで常に許可\n許可しない";
    expect(pressedPermissionApproval(card, "一度だけ許可")).toEqual({
      card_kind:
        "MuseにCloudflareでexecuteを実行することを許可しますか？ 一度だけ許可 このサイトで常に許可 許可しない",
      button: "一度だけ許可",
    });
  });
});
