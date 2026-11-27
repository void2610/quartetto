// CM-04: アカウントのプラグインは全てのクラウドセッションで読み込まれるため、
// 作業中のリポジトリが void2610/quartetto のときだけ機能を有効にする。
// 正典は $.vcs.detect の remote で判定すると書くが、実物の $ に vcs という名詞はないため、
// register.ts が $.process.run で git remote を読んで、この関数で判定する (I-03)。

/** git remote の URL が void2610/quartetto を指すか (https / ssh / ホスト別名の各形式に対応) */
export function isQuartettoRemote(remoteUrl: string): boolean {
  return /(?:^|[/:])void2610\/quartetto(?:\.git)?\/?$/.test(remoteUrl.trim());
}
