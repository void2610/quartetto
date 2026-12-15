import { parseBriefHeaders } from "@quartetto/core/pure/brief";
import { githubRepository } from "@quartetto/core/pure/operations";
import { state } from "./state.js";

// アカウント全体で有効なプラグインでも、設定にないリポジトリの作業には干渉しない。
export function isQuartettoRemote(
  remoteUrl: string,
  repository = state.operations?.repository,
): boolean {
  return !!repository && githubRepository(remoteUrl) === repository;
}

/** 9.1 の指示書 (QT-LEASE 行) を受けたセッションは Worker。quartetto のフォルダで動いても Conductor ではない */
export function isWorkerBrief(text: string): boolean {
  // Worker の mod と同じ読み方にする (send_message で届く指示書は各行が字下げされる)
  return parseBriefHeaders(text).lease_id !== null;
}
