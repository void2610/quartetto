// セッション内の状態 (旧 CM-03 の PluginState)。
// 実物の $ には state という名詞はなく、モジュールの環境はセッション中維持されるため、
// 状態はこのモジュールの値として持つ。セッションをまたぐ正は Hub 側にある (V-04)。
import type { ConsoleConversationItem } from "@quartetto/core/pure/console";
import type { PoolUsage } from "@quartetto/core/pure/usage";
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
  /** since はこの状態になった時刻、lastActivityAt は Worker が最後に動いた時刻 (FIX-68 のブリーフ)、activityText はいまの作業の1行 */
  execStatusCache: Record<
    string,
    {
      state?: string;
      changes?: number;
      since?: string;
      lastActivityAt?: string;
      activityText?: string;
    }
  >;
  /** FIX-62: needs_input / failed への変化の保留。2回続けて同じ状態を見てから記録する */
  execStatusPending: Record<string, { state: string; count: number }>;
  /** WK-10: lease ごとの muse 停滞の観測 (status の中身、変わらなくなった時刻、起こしたかどうか) */
  museStall: Record<string, { content: string; since: string; woke: boolean; nudgedAt?: string }>;
  prRework: Record<string, number>;
  /** FIX-11: lease ごとに報告のやり直しを求めた回数 */
  reportRetries: Record<string, number>;
  /** Muse 側の応答エラーが続けて見えた回数 (mod が続きを頼み、3回で Conductor を起こす) */
  museErrorRetries: Record<string, number>;
  /** WK-08: lease ごとの status の連続の失敗。error は直近の文、wokeAt は最後に起こした時刻 (ISO) と、そのときの文 */
  statusFailures: Record<string, StatusFailure>;
  /** RL-07: SSH 準備を最後に行った時刻 (ISO)。未実施なら null */
  sshSetupLastAt: string | null;
  questionNotified: number;
  pendingUtterances: UtteranceRef[];
  /** FIX-26 (G-06): repo (owner/name) → branch_policy の mode。session.start で Hub から引く */
  projectPolicies: Record<string, "pr" | "direct">;
  /** CN-15: このセッションの ID ($.session.id()) */
  sessionId: string | null;
  /** CN-15: Conductor の様子。turn.start で working、turn.complete で idle */
  conductorWorking: boolean;
  /** CN-15: 今のターンが始まった時刻 (ISO) */
  turnStartedAt: string | null;
  /** CN-15: 最後に返事をした時刻 (ISO) */
  turnCompletedAt: string | null;
  /** CN-13: 直近にこのセッションを起こした Console の伝言の id (con_)。返事の in_reply_to に使う */
  pendingConsoleReplyTo: string | null;
  /** CN-12: 待ち受けループを始めたかどうか */
  consoleWaitStarted: boolean;
  /** FIX-68: ブリーフに出すタスクの題名 (task_id → 題名) */
  briefTitles: Record<string, string>;
  /** FIX-63: pick したが会話に入ったと確かめられていない伝言 (id → 渡した文・回数・最後に渡した時刻) */
  pendingDeliveries: Record<string, { text: string; attempts: number; lastAt: number }>;
  /** CN-17: セッション開始時に引いた Console の会話と、前のセッションの id */
  consoleContextCache: {
    items: ConsoleConversationItem[];
    previousSessionId: string | null;
    fetched_at: string;
  } | null;
  /** CN-17: 会話の差し込みはセッションの最初のターンだけ */
  consoleContextInjected: boolean;
  /** Claude の契約枠の使用量 (最後に測った値と水準)。起動し直した後の最初は Hub から読む */
  usage: PoolUsage | null;
  usageLoaded: boolean;
  usageMeasuredAt: number | null;
  usageReportedAt: number | null;
  /** G-15: Claude の契約枠を使う executor の id */
  claudeExecutorIds: string[];
  /** Muse の契約枠の使用量 (最後に測った値)。Claude と同じく最初は Hub から読む */
  museUsage: PoolUsage | null;
  museUsageLoaded: boolean;
  museUsageMeasuredAt: number | null;
  museUsageReportedAt: number | null;
}

export const state: ConductorState = {
  eventCursor: "0",
  wakeLog: [],
  contextCache: null,
  summaryCache: null,
  execStatusCache: {},
  execStatusPending: {},
  museStall: {},
  prRework: {},
  reportRetries: {},
  museErrorRetries: {},
  statusFailures: {},
  sshSetupLastAt: null,
  questionNotified: 0,
  pendingUtterances: [],
  projectPolicies: {},
  sessionId: null,
  conductorWorking: false,
  turnStartedAt: null,
  turnCompletedAt: null,
  pendingConsoleReplyTo: null,
  consoleWaitStarted: false,
  pendingDeliveries: {},
  briefTitles: {},
  consoleContextCache: null,
  consoleContextInjected: false,
  usage: null,
  usageLoaded: false,
  usageMeasuredAt: null,
  usageReportedAt: null,
  claudeExecutorIds: [],
  museUsage: null,
  museUsageLoaded: false,
  museUsageMeasuredAt: null,
  museUsageReportedAt: null,
};
