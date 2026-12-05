// CM-04: アカウントのプラグインは全てのクラウドセッションで読み込まれるため、
// 作業中のリポジトリが sample-team/quartetto のときだけ機能を有効にする。
// register.ts が $.vcs.detect で作業コピーを取り、その remote をこの関数で判定する。

import { parseBriefHeaders } from "@quartetto/core/pure/brief";

/** git remote の URL が sample-team/quartetto を指すか (https / ssh / ホスト別名の各形式に対応) */
export function isQuartettoRemote(remoteUrl: string): boolean {
  return /(?:^|[/:])sample-team\/quartetto(?:\.git)?\/?$/.test(remoteUrl.trim());
}

/** 9.1 の指示書 (QT-LEASE 行) を受けたセッションは Worker。quartetto のフォルダで動いても Conductor ではない */
export function isWorkerBrief(text: string): boolean {
  // Worker の mod と同じ読み方にする (send_message で届く指示書は各行が字下げされる)
  return parseBriefHeaders(text).lease_id !== null;
}
