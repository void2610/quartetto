// CM-04: アカウントのプラグインは全てのクラウドセッションで読み込まれるため、
// 作業中のリポジトリが sample-team/quartetto のときだけ機能を有効にする。
// register.ts が $.vcs.detect で作業コピーを取り、その remote をこの関数で判定する。

/** git remote の URL が sample-team/quartetto を指すか (https / ssh / ホスト別名の各形式に対応) */
export function isQuartettoRemote(remoteUrl: string): boolean {
  return /(?:^|[/:])sample-team\/quartetto(?:\.git)?\/?$/.test(remoteUrl.trim());
}

/** 9.1 の指示書 (QT-LEASE 行) を受けたセッションは Worker。quartetto の worktree で動いても Conductor ではない */
export function isWorkerBrief(text: string): boolean {
  return /^QT-LEASE:[ \t]*\S+/m.test(text);
}
