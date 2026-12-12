// Muse の承認カードのうち、見張り (mod と qt-muse) が Conductor を起こさずに
// 自分で押してよいものの表。表に無い求めは「一度だけ許可」も押さず、
// いまどおり Conductor の起こしに出す。
// mod はこの表で押すかどうかを決め、qt-muse は押す直前に実際のカードの文で
// もう一度照らす (求めが入れ替わっていたら押さない)。
// Conductor の手動の approve でも qt-muse がこの表を引き、合えば表のボタンを押す
// (合わなければいまどおり一度だけの許可を押す)。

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
      "Muse に SSH 経由で github に接続することを許可しますか？（「常に許可」はポート 22 の github のみを対象とします）",
    button: "このサイトで常に許可",
  },
];

/**
 * 照合用に文をそろえる。双方向制御文字 (⁨ ⁩ 等) は除き、改行と連続する
 * 空白は 1 つの空白に畳む。日本語の文字に隣り合う空白は、空白の無い形
 * (「MuseにSSH経由で…」) でも合うように除く。英数字どうしの空白は残すので、
 * 宛先やポートが改行で割れた文 (「git\nhub」「2\n2」) は合わない。
 */
function normalizeForMatch(text: string): string {
  return text
    .replace(/[\u2066-\u2069\u200e\u200f]/g, "")
    .replace(/\s+/g, " ")
    .replace(/ (?=[^ -~])|(?<=[^ -~]) /g, "")
    .trim();
}

/**
 * 承認カードの文が表の行に合えばその行を返し、合わなければ null。
 * カードの文にはボタンや説明の行も混ざるため、求めの文が行の頭から
 * 始まるときだけ合うとする。見出しと説明が改行で分かれていても、
 * 改行を畳んで全体で照らすので合う。説明の行の途中にある引用や、
 * 似た宛先・ポートの求めでは合わない (求めの文全体の一致で見るため)。
 * 求めの直後に英数字や「.」「:」「-」「_」が続く形も合わない
 * (表の求めがポートや宛先で終わる行でも、続きのある別の対象に合わないため)。
 */
export function autoPermissionApproval(
  cardText: string | null | undefined,
): AutoPermissionApproval | null {
  if (!cardText) return null;
  // 行の頭の位置。求めがそこから始まる形だけを見る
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
        const next = tail[request.length];
        return next === undefined || !/[A-Za-z0-9.:_-]/.test(next);
      });
    }) ?? null
  );
}
