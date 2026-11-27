// セッション内の状態 (旧 CM-03 の PluginState)。
// 実物の $ には state という名詞はなく、モジュールの環境はセッション中維持されるため、
// 状態はこのモジュールの値として持つ。セッションをまたぐ正は Hub 側にある (V-04)。
import type { Grant, Mode } from "./modes.js";
import type { UtteranceRef } from "./utterances.js";

export interface ContextCache {
  text: string;
  fetched_at: string;
}

export interface WakeLogEntry {
  at: string;
  note: string;
}

export interface ConductorState {
  mode: Mode;
  grants: Grant[];
  eventCursor: string;
  wakeLog: WakeLogEntry[];
  contextCache: ContextCache | null;
  summaryCache: Record<string, unknown> | null;
  execStatusCache: Record<string, { state?: string }>;
  prRework: Record<string, number>;
  /** FIX-11: lease ごとに報告のやり直しを求めた回数 */
  reportRetries: Record<string, number>;
  /** RL-07: SSH 準備を最後に行った時刻 (ISO)。未実施なら null */
  sshSetupLastAt: string | null;
  questionNotified: number;
  pendingUtterances: UtteranceRef[];
}

export const state: ConductorState = {
  mode: "think",
  grants: [],
  eventCursor: "0",
  wakeLog: [],
  contextCache: null,
  summaryCache: null,
  execStatusCache: {},
  prRework: {},
  reportRetries: {},
  sshSetupLastAt: null,
  questionNotified: 0,
  pendingUtterances: [],
};

/** MD-01: セッション開始時は必ず think */
export function resetForSessionStart(): void {
  state.mode = "think";
}
