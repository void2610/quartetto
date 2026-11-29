// セッション内の状態 (旧 CM-03 の PluginState)。
// 実物の $ には state という名詞はなく、モジュールの環境はセッション中維持されるため、
// 状態はこのモジュールの値として持つ。セッションをまたぐ正は Hub 側にある (V-04)。
import type { UtteranceRef } from "./utterances.js";

export interface ContextCache {
  text: string;
  fetched_at: string;
}

export interface WakeLogEntry {
  at: string;
  note: string;
}

export interface StatusFailure {
  count: number;
  error: string;
  woke?: { at: string; error: string };
}

export interface ConductorState {
  eventCursor: string;
  wakeLog: WakeLogEntry[];
  contextCache: ContextCache | null;
  summaryCache: Record<string, unknown> | null;
  execStatusCache: Record<string, { state?: string }>;
  prRework: Record<string, number>;
  /** FIX-11: lease ごとに報告のやり直しを求めた回数 */
  reportRetries: Record<string, number>;
  /** WK-08: lease ごとの status の連続の失敗。error は直近の文、wokeAt は最後に起こした時刻 (ISO) と、そのときの文 */
  statusFailures: Record<string, StatusFailure>;
  /** RL-07: SSH 準備を最後に行った時刻 (ISO)。未実施なら null */
  sshSetupLastAt: string | null;
  questionNotified: number;
  pendingUtterances: UtteranceRef[];
  /** FIX-26 (G-06): repo (owner/name) → branch_policy の mode。session.start で Hub から引く */
  projectPolicies: Record<string, "pr" | "direct">;
}

export const state: ConductorState = {
  eventCursor: "0",
  wakeLog: [],
  contextCache: null,
  summaryCache: null,
  execStatusCache: {},
  prRework: {},
  reportRetries: {},
  statusFailures: {},
  sshSetupLastAt: null,
  questionNotified: 0,
  pendingUtterances: [],
  projectPolicies: {},
};
