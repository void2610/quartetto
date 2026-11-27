// CM-04: アカウントのプラグインは全てのクラウドセッションで読み込まれるため、
// 作業中のリポジトリが void2610/quartetto のときだけ機能を有効にする。
// register.ts が $.vcs.detect で作業コピーを取り、その remote をこの関数で判定する。

/** git remote の URL が void2610/quartetto を指すか (https / ssh / ホスト別名の各形式に対応) */
export function isQuartettoRemote(remoteUrl: string): boolean {
  return /(?:^|[/:])void2610\/quartetto(?:\.git)?\/?$/.test(remoteUrl.trim());
}
