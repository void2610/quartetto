import { describe, expect, it } from "vitest";
import {
  AUTO_PERMISSION_APPROVALS,
  autoPermissionApproval,
} from "../src/pure/permission-approval.js";

const GITHUB_SSH =
  "Muse に SSH 経由で github に接続することを許可しますか？（「常に許可」はポート 22 の github のみを対象とします）";

describe("自動で押してよい承認の表", () => {
  it("github への SSH (ポート 22) の求めだけが、「このサイトで常に許可」を押す対象になる", () => {
    const card = `${GITHUB_SSH}\n一度だけ許可\nこのサイトで常に許可\n許可しない`;
    expect(autoPermissionApproval(card)).toEqual({
      id: "ssh-github-port-22",
      request: GITHUB_SSH,
      button: "このサイトで常に許可",
    });
    // 空白の無い形と、宛先を囲む双方向制御文字があっても合う
    expect(
      autoPermissionApproval(
        "MuseにSSH経由で\u2068github\u2069に接続することを許可しますか？（「常に許可」はポート22のgithubのみを対象とします）",
      )?.id,
    ).toBe("ssh-github-port-22");
    expect(AUTO_PERMISSION_APPROVALS).toHaveLength(1);
  });

  it("見出しと説明が改行で分かれた SSH github:22 の本文が表に合う", () => {
    const split =
      "Muse に SSH 経由で github に接続することを許可しますか？\n（「常に許可」はポート 22 の github のみを対象とします）\n一度だけ許可\nこのサイトで常に許可\n許可しない";
    expect(autoPermissionApproval(split)?.id).toBe("ssh-github-port-22");
    // 見出しの前に別の行があっても、連続する空白が混ざっても合う
    expect(
      autoPermissionApproval(
        "ブラウザーの承認リクエスト\n  Muse  に   SSH 経由で github に接続することを許可しますか？\n\n（「常に許可」はポート  22 の github のみを対象とします）\n一度だけ許可\n許可しない",
      )?.id,
    ).toBe("ssh-github-port-22");
  });

  it("改行で分かれていても、宛先かポートが違う本文は合わない", () => {
    for (const card of [
      "Muse に SSH 経由で example.com に接続することを許可しますか？\n（「常に許可」はポート 22 の example.com のみを対象とします）\n一度だけ許可\n許可しない",
      "Muse に SSH 経由で github に接続することを許可しますか？\n（「常に許可」はポート 443 の github のみを対象とします）\n一度だけ許可\n許可しない",
      // 説明の宛先だけが違う・ポートだけが違う形も合わない
      "Muse に SSH 経由で github に接続することを許可しますか？\n（「常に許可」はポート 22 の github.com のみを対象とします）",
      "Muse に SSH 経由で github に接続することを許可しますか？\n（「常に許可」はポート 220 の github のみを対象とします）",
    ]) {
      expect(autoPermissionApproval(card)).toBeNull();
    }
  });

  it("Cloudflare の execute など、表に無い求めは対象にならない", () => {
    for (const card of [
      "Muse に Cloudflare で execute を実行することを許可しますか？\n一度だけ許可\nこのサイトで常に許可\n許可しない",
      "Museに\u2068api.cloudflare.com\u2069との情報共有を許可しますか？\n一度だけ許可\nこのサイトで常に許可\n許可しない",
      // 宛先・ポートが違う SSH は合わない
      "Muse に SSH 経由で example.com に接続することを許可しますか？（「常に許可」はポート 22 の example.com のみを対象とします）",
      "Muse に SSH 経由で github に接続することを許可しますか？（「常に許可」はポート 443 の github のみを対象とします）",
      "Muse に SSH 経由で github.com に接続することを許可しますか？（「常に許可」はポート 22 の github.com のみを対象とします）",
      // 説明の行に求めの文が引用されていても、求めそのものではないので合わない
      `Muse に Cloudflare で execute を実行することを許可しますか？\n前の求め: ${GITHUB_SSH}\n一度だけ許可\n許可しない`,
      "",
      null,
      undefined,
    ]) {
      expect(autoPermissionApproval(card)).toBeNull();
    }
  });
});
