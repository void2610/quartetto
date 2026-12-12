// 表に無い求めを自動で押さないため、押してよい求めだけをここに並べる

export interface AutoPermissionApproval {
  /** 表の行の名前 (Hub の記録に入れる) */
  id: string;
  /** 承認カードの求めの文。改行と空白の有無は照合で見ない */
  request: string;
  /** 押すボタン */
  button: string;
}

/** 自動で押してよい承認の表。増やすときは、求めの文が対象をその範囲に限っていることを確かめる */
export const AUTO_PERMISSION_APPROVALS: readonly AutoPermissionApproval[] = [
  {
    id: "ssh-github-port-22",
    request:
      "MuseにSSH経由でgithubに接続することを許可しますか？ 「常に許可」はポート22のgithubのみを対象とします。",
    button: "このサイトで常に許可",
  },
];

export interface PressedPermissionApproval {
  /** 表に合えばその行の名前、合わなければカード本文の先頭 */
  card_kind: string;
  /** 実際に押したボタンの文 */
  button: string;
}

/** 英数字どうしの空白は残し、宛先やポートが改行で割れた文が合わないようにする */
function normalizeForMatch(text: string): string {
  return text
    .replace(/[\u2066-\u2069\u200e\u200f]/g, "")
    .replace(/\s+/g, " ")
    .replace(/ (?=[^ -~])|(?<=[^ -~]) /g, "")
    .trim();
}

/** 説明の途中の引用や続きのある宛先・ポートに合わないよう、行頭からの全体一致で見る */
export function autoPermissionApproval(
  cardText: string | null | undefined,
): AutoPermissionApproval | null {
  if (!cardText) return null;
  const lineStarts = [0];
  for (let i = 0; i < cardText.length; i++) {
    if (cardText[i] === "\n") lineStarts.push(i + 1);
  }
  const tails = lineStarts.map((start) => normalizeForMatch(cardText.slice(start)));
  return (
    AUTO_PERMISSION_APPROVALS.find((row) => {
      const request = normalizeForMatch(row.request);
      return tails.some((tail) => {
        if (!tail.startsWith(request)) return false;
        // 求めが区切りで終わるなら対象は閉じているので、直後の説明の文は見ない
        const last = request[request.length - 1] ?? "";
        if (!/[A-Za-z0-9.:_-]/.test(last)) return true;
        const next = tail[request.length];
        return next === undefined || !/[A-Za-z0-9.:_-]/.test(next);
      });
    }) ?? null
  );
}

/** 押したカードを Hub の記録で見分けられるよう、種類と押したボタンを組にする */
export function pressedPermissionApproval(
  cardText: string | null | undefined,
  button: string,
): PressedPermissionApproval {
  const head = (cardText ?? "")
    .replace(/[\u2066-\u2069\u200e\u200f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
  return {
    card_kind: autoPermissionApproval(cardText)?.id ?? (head || "（カードの文が読めません）"),
    button: button.replace(/\s+/g, " ").trim(),
  };
}
