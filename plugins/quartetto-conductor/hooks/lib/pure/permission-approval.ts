// Muse の承認カードのうち、見張り (mod と qt-muse) が Conductor を起こさずに
// 自分で押してよいものの表。表に無い求めは「一度だけ許可」も押さず、
// いまどおり Conductor の起こしに出す。
// mod はこの表で押すかどうかを決め、qt-muse は押す直前に実際のカードの文で
// もう一度照らす (求めが入れ替わっていたら押さない)。

export interface AutoPermissionApproval {
  /** 表の行の名前 (Hub の記録に入れる) */
  id: string;
  /** 承認カードの求めの文 (1行)。空白の有無は照合で見ない */
  request: string;
  /** 押すボタン */
  button: string;
}

/** 自動で押してよい承認の表。増やすときは、求めの文が対象をその範囲に限っていることを確かめる */
export const AUTO_PERMISSION_APPROVALS: readonly AutoPermissionApproval[] = [
  {
    id: "ssh-github-port-22",
    request:
      "Muse に SSH 経由で github に接続することを許可しますか？（「常に許可」はポート 22 の github のみを対象とします）",
    button: "このサイトで常に許可",
  },
];

/** 照合用に文をそろえる。双方向制御文字 (⁨ ⁩ 等) と空白の違いは見ない */
function normalizeLine(line: string): string {
  return line.replace(/[\u2066-\u2069\u200e\u200f]/g, "").replace(/\s+/g, "");
}

/**
 * 承認カードの文が表の行に合えばその行を返し、合わなければ null。
 * カードの文にはボタンや説明の行も混ざるため、求めの文の行がそのまま
 * あるときだけ合うとする (説明の中の引用や、似た宛先・ポートの求めでは合わない)。
 */
export function autoPermissionApproval(
  cardText: string | null | undefined,
): AutoPermissionApproval | null {
  if (!cardText) return null;
  const lines = cardText.split("\n").map(normalizeLine);
  return (
    AUTO_PERMISSION_APPROVALS.find((row) => lines.includes(normalizeLine(row.request))) ?? null
  );
}
