// セッション内の状態 (旧 CM-03 の PluginState)。
// 実物の $ には state という名詞はなく、モジュールの環境はセッション中維持されるため、
// 状態はこのモジュールの値として持つ。セッションをまたぐ正は Hub 側にある (V-04)。
import type { ConsoleConversationItem } from "@quartetto/core/pure/console";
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
  /** CN-13: 直近にこのセッションを起こした Console の発言の id (con_)。返事の in_reply_to に使う */
  pendingConsoleReplyTo: string | null;
  /** CN-12: 待ち受けループを始めたかどうか */
  consoleWaitStarted: boolean;
  /** メインのループで最後にツールを呼び始めた時刻 (ms)。ターンの途中かの判定に使う */
  lastToolCallAt: number | null;
  /** ターンの途中に渡してまだ返事をしていない人間の発言と、渡してからのツールの呼び出しの数 */
  unansweredConsole: { items: { id: string; head: string }[]; callsSince: number };
  /** FIX-68: ブリーフに出すタスクの題名 (task_id → 題名) */
  briefTitles: Record<string, string>;
  /** FIX-63: pick したが会話に入ったと確かめられていない発言 (id → 渡した文・回数・最後に渡した時刻)。via は最初に渡した経路 (tool_context の分は次のツールの結果にも載せ直す) */
  pendingDeliveries: Record<
    string,
    { text: string; attempts: number; lastAt: number; via?: "tool_context" | "wake" }
  >;
  /** CN-17: セッション開始時に引いた Console の会話と、前のセッションの id */
  consoleContextCache: {
    items: ConsoleConversationItem[];
    previousSessionId: string | null;
    fetched_at: string;
  } | null;
  /** CN-17: 会話の差し込みはセッションの最初のターンだけ */
  consoleContextInjected: boolean;
  /** pool ごとの使用量の記録 (usage.ts の PoolUsageEntry)。起動し直した後の最初は Hub から読む */
  poolUsage: Record<string, import("./usage.js").PoolUsageEntry>;
  /** 使用量の上限の知らせを出した窓の戻る時刻 (ISO)。同じ上限で二度出さないため */
  usageLimitNotifiedUntil: string | null;
  /** Conductor の様子に出している使用量の上限の戻る時刻 (ISO)。止まっていなければ null */
  conductorUsageLimitUntil: string | null;
  /** 閉じた lease の Worker の常駐を最後に掃除した時刻 (ms) */
  hostSweptAt: number | null;
  /** G-15: Claude の契約枠を使う executor の id */
  claudeExecutorIds: string[];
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
  lastToolCallAt: null,
  pendingDeliveries: {},
  unansweredConsole: { items: [], callsSince: 0 },
  briefTitles: {},
  consoleContextCache: null,
  consoleContextInjected: false,
  poolUsage: {},
  usageLimitNotifiedUntil: null,
  conductorUsageLimitUntil: null,
  claudeExecutorIds: [],
  hostSweptAt: null,
};
