// lease を閉じるとき、uloop が開いた Unity のエディターを閉じる。閉じ忘れは数日かけて数十GB に膨らみ Mac を落とす
// 実装は companion-processes.ts の一体プロセスの仕組みに載せ替えた (docs/design/worker-reuse.md の4節)。
// このファイルは Unity 専用の従来の入口を保つための薄い委譲。
import {
  COMPANION_SCAN_SCRIPT,
  UNITY_EDITOR_KIND,
  closeCompanionProcesses,
  companionCloseScript,
  companionPids,
} from "./companion-processes.js";

/** TERM のあと、これだけ待って閉じていなければ KILL する */
export const UNITY_CLOSE_GRACE_SECONDS = UNITY_EDITOR_KIND.graceSeconds;

export const UNITY_CLOSE_SCAN_SCRIPT = COMPANION_SCAN_SCRIPT;

/** workdir を -projectPath に持ち -launchedByUloop で開いた Unity のエディターと、その子 (AssetImportWorker) の pid */
export function uloopUnityPids(ps: string, workdir: string): number[] {
  return companionPids(ps, workdir, [UNITY_EDITOR_KIND])[0]?.pids ?? [];
}

/** TERM を送り、猶予のうちに閉じなかったものだけ KILL する */
export function unityCloseScript(pids: readonly number[]): string {
  return companionCloseScript(pids, UNITY_CLOSE_GRACE_SECONDS);
}

/** 閉じた pid を返す。該当が無ければ空。close 全体を止めないよう、失敗は呼び出し側で握る */
export async function closeUloopUnity(
  run: (script: string, init?: { timeoutMs?: number }) => Promise<string>,
  workdir: string,
): Promise<number[]> {
  const closed = await closeCompanionProcesses(run, workdir, [UNITY_EDITOR_KIND]);
  return closed[0]?.pids ?? [];
}
