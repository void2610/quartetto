// セッション内の状態 (旧 CM-03 の PluginState)。
// 実物の $ には state という名詞はなく、モジュールの環境はセッション中維持されるため、
// 状態はこのモジュールの値として持つ。セッションをまたぐ正は Hub 側にある (V-04)。
import type { Authorization, HumanUtterance } from "./authorizations.js";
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
  /** 有効な許可 (7.3)。FIX-23 でモードは廃止 */
  authorizations: Authorization[];
  /** MD-03 の照合用: このセッションで受けた人間の発言 */
  humanUtterances: HumanUtterance[];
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
  /** FIX-26 (G-06): repo (owner/name) → branch_policy の mode。session.start で Hub から引く */
  projectPolicies: Record<string, "pr" | "direct">;
}

export const state: ConductorState = {
  authorizations: [],
  humanUtterances: [],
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
  projectPolicies: {},
};

/** セッション開始時: 許可と発言の控えはセッション単位で持ち直す (MD-03) */
export function resetForSessionStart(): void {
  state.authorizations = [];
  state.humanUtterances = [];
}
