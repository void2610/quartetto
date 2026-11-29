// qt-muse の状態と報告の整形 (MU-03, MU-04)。ドライバから分離した純粋な部分。
import { type QtReport, parseQtReport } from "@quartetto/core/pure/report";
import { isPanelBusy } from "./panel.js";

export type MuseTaskState = "running" | "needs_approval" | "done" | "failed" | "driver_error";

export interface MuseStatus {
  state: MuseTaskState;
  last_messages: string[];
  approval_request?: string;
  report?: QtReport | null;
  diagnostics?: string;
  /** MU-20: 右のパネルのアバターの下の表示 (このスレッドの状態) */
  panel_status?: string | null;
}

/** ページから読んだ生の観測 */
export interface RawObservation {
  /** 停止ボタンが見える = 実行中 */
  stopVisible: boolean;
  /** 承認依頼の文面。無ければ null */
  approvalText: string | null;
  /** 発言の末尾 (最大3件) */
  messages: string[];
  /** エラー表示の文面。無ければ null */
  errorText: string | null;
  /** MU-20: 右のパネルのアバターの下の表示。読めなければ null */
  panelStatus?: string | null;
}

/** 観測を MU-04 の状態へ写す。done のときは最後の応答から qt-report を取り出す */
export function toMuseStatus(obs: RawObservation): MuseStatus {
  if (obs.errorText) {
    return { state: "failed", last_messages: obs.messages };
  }
  if (obs.approvalText) {
    return {
      state: "needs_approval",
      last_messages: obs.messages,
      approval_request: obs.approvalText,
    };
  }
  const panel = obs.panelStatus === undefined ? {} : { panel_status: obs.panelStatus };
  if (obs.stopVisible) {
    return { state: "running", last_messages: obs.messages, ...panel };
  }
  const last = obs.messages[obs.messages.length - 1] ?? "";
  const report = parseQtReport(last);
  // 会話に出さずに VM で作業を続けている間も、パネルにはこのスレッドの作業が出る (MU-20)
  if (!report && isPanelBusy(obs.panelStatus ?? null)) {
    return { state: "running", last_messages: obs.messages, ...panel };
  }
  // 応答が済んでいて報告があるか、少なくとも発言があれば done とみなす
  return { state: "done", last_messages: obs.messages, report, ...panel };
}
