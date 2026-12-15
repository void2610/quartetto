import type { ConsoleConversationItem } from "@quartetto/core/pure/console";
// セッション内の状態 (旧 CM-03 の PluginState)。
// 実物の $ には state という名詞はなく、モジュールの環境はセッション中維持されるため、
// 状態はこのモジュールの値として持つ。セッションをまたぐ正は Hub 側にある (V-04)。
import type { Operations } from "@quartetto/core/pure/operations";
import type { UtteranceRef } from "./utterances.js";

export interface ContextCache {
  text: string;
  fetched_at: string;
}

/** 人間: すぐ起こす。要対応: 集めてから起こす。お知らせ: 起こさず次の起こしに添える */
export type WakeCategory = "human" | "attention" | "info";

export interface WakeRecheck {
  check: string;
  /** 確かめる相手 (lease・task・PR の ref、host:pid)。どれか1つでも成り立てば残す */
  refs: string[];
  /** 期待するいまの状態 */
  state?: string;
  /** 期待する報告の見分け。finished の起こしが前の段の報告でないことを確かめる */
  reportKey?: string;
  /** 期待する承認カードの見分け。替わったカードの古い本文を届けないため */
  approvalKey?: string;
}

export interface WakeEvent {
  /** kind:ref:action。同じ鍵は1件にまとめて数だけ増やす */
  key: string;
  kind: string;
  ref: string;
  action: string;
  category: WakeCategory;
  /** 節の中の1行 (複数行でもよい) */
  text: string;
  count: number;
  firstAt: number;
  lastAt: number;
  /** 人間の発言の id (con_)。delivered の記録に使う */
  messageId?: string;
  /** 同じ ref・同じ action にまとめた発言の id (messageId を含む)。すべて delivered にする */
  messageIds?: string[];
  /** 送る前に確かめ直す条件。確かめは種類 (check) ごとに wake-recheck.ts へ登録する */
  recheck?: WakeRecheck;
  /** 送り出し直前に本文を作り直す種類 */
  refresh?: "restart";
  /** ターンの途中にツールの結果の context で載せた連番 (会話に目印が出たら届いたとみなす) */
  carriedSeqs?: number[];
}

export interface WakeInflight {
  seq: number;
  text: string;
  events: WakeEvent[];
  attempts: number;
  lastAt: number;
  asUser?: boolean;
}

export interface WakeQueueState {
  pendingUsageNotice?: { until: string; attempt: number } | null;
  primaryWaits?: Record<string, { projectId: string; requires?: string; since: number }>;
  items: WakeEvent[];
  /** 起こす文の連番。目印 [qt-wake] #連番 に使う */
  seq: number;
  /** 最後に prompt.submit で起こした時刻 (ms) */
  lastWakeAt: number;
  /** 送りかけ。目印が会話に出るまで次の prompt.submit をしない */
  inflight: WakeInflight | null;
  /** 二度起こさないための鍵 (起動し直しをまたいで残す) */
  seen: string[];
  /** 前に送ったいまの状態のまとめ (label → 値) */
  lastBrief: Record<string, string> | null;
  /** 次の起こしでまとめを全部出す (起動し直しと文脈の圧縮の後) */
  fullBriefNext: boolean;
  /** 使用量の上限で送れなかった分がある */
  heldByLimit: boolean;
  /** 人間がアプリで止めたので、人間の発言が来るまで送らない */
  stopped: boolean;
}

export function emptyWakeQueue(): WakeQueueState {
  return {
    items: [],
    seq: 0,
    lastWakeAt: 0,
    inflight: null,
    seen: [],
    lastBrief: null,
    fullBriefNext: true,
    heldByLimit: false,
    stopped: false,
  };
}

export interface StatusFailure {
  count: number;
  error: string;
  woke?: { at: string; error: string };
}

export interface ConductorState {
  operations?: Operations;
  runtimeDir?: string;
  eventCursor: string;
  /** 起こす出来事の控えと送りかけ (wake-queue.ts) */
  wakeQueue: WakeQueueState;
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
      /** 最後に見た報告の見分け (reportKeyOf)。状態が finished のままでも、変われば新しい報告として扱う */
      reportKey?: string;
      /** この状態を観測した時刻 (ms)。送信で無効化したときは送信時刻 */
      observedAt?: number;
      /** この状態が属する段。送信で段が進む */
      epoch?: number;
      /** 済み報告はあるが成果物の URL が無く、関門で止めている */
      deliverableWaiting?: boolean;
      /** 本物の承認カードで止まっている */
      approvalWaiting?: boolean;
      /** 起こしに出した承認の求めの見分け (サイドチャットの見出し＋求めの文)。
       *  自動承認に失敗して起こした同じ求めを、見回りのたびに押し直さないため */
      approvalRequest?: string;
      /** 自動で押した承認の求めの見分け。別のサイドチャットの走査の控えから
       *  同じ求めがもう一度返っても、押し直さず起こしにも出さないため */
      autoApprovedRequest?: string;
      /** 同じ求めを 10 分空けて再び試すため、失敗した求めと時刻 (ms) を控える */
      autoApprovalFailedRequest?: string;
      autoApprovalFailedAt?: number;
    }
  >;
  /** lease ごとの段。新しい指示を送るたびに進み、前の段の報告を新しい報告と読まない */
  leaseEpoch: Record<string, number>;
  /** FIX-62: needs_input / failed への変化の保留。2回続けて同じ状態を見てから記録する */
  execStatusPending: Record<string, { state: string; count: number }>;
  /** lease ごとに Hub のタスクの成果物へ載せ済みの Artifact の URL。2回送らないため */
  publishedArtifactRefs: Record<string, string[]>;
  /** lease ごとに status を最後に引いた時刻 (ISO)。休んでいる Worker を毎回引かないため (resting-poll.ts) */
  restingPolledAt: Record<string, string>;
  /** lease ごとの Worker 側の動き (lease-motion.ts)。key は最後に見た中身、since はそれが変わった時刻、sentAt は送った最後の時刻、nudgedAt は mod が急かした時刻 */
  leaseMotion: Record<
    string,
    {
      key: string;
      since: string;
      sentAt?: string;
      nudgedAt?: string;
      /** この状態の起こしが Conductor に届いた時刻 */
      handledAt?: string;
      running?: string;
      /** 最後に読んだ Muse の信号。読めなければ null、まだ読んでいなければ無い */
      stopVisible?: boolean | null;
      busy?: boolean | null;
      panelStatus?: string | null;
      panelState?: "unknown";
      lastMessageHead?: string | null;
      threadOpenItems?: number | null;
      panelActiveLast?: string | null;
      /** worker.urge_deferred を送った停滞の since。同じ停滞では二度送らない */
      urgeDeferredFor?: string;
    }
  >;
  /** lease ごとに mod が最後に急かした時刻。leaseMotion と違い、Worker が動いても消さない */
  leaseNudgedAt: Record<string, string>;
  prRework: Record<string, number>;
  /** FIX-11: lease ごとに報告のやり直しを求めた回数 */
  reportRetries: Record<string, number>;
  /** lease ごとに成果物の URL の無い済み報告へ URL を求めた回数 */
  deliverableRetries: Record<string, number>;
  /** Muse 側の応答エラーが続けて見えた回数 (mod が続きを頼み、3回で Conductor を起こす) */
  museErrorRetries: Record<string, number>;
  /** lease ごとに、Muse の報告の無い終わりを最初に見た時刻 (ms) とそのときの中身。アダプターは引くたびに作り直されるのでここに持つ */
  museDoneNoReport: Record<string, { content: string; at: number }>;
  /** WK-08: lease ごとの status の連続の失敗。error は直近の文、wokeAt は最後に起こした時刻 (ISO) と、そのときの文 */
  statusFailures: Record<string, StatusFailure>;
  /** RL-07: SSH 準備を最後に行った時刻 (ISO)。未実施なら null */
  sshSetupLastAt: string | null;
  questionNotified: number;
  pendingUtterances: UtteranceRef[];
  /** conductor-memory: 分類と登録の失敗の再送用の控え (次の起こしで再送する) */
  pendingHubWrites: { method: "POST" | "PATCH"; path: string; body: Record<string, unknown> }[];
  /** FIX-26 (G-06): repo (owner/name) → branch_policy の mode。session.start で Hub から引く */
  projectPolicies: Record<string, "pr" | "direct">;
  /** CN-15: このセッションの ID ($.session.id()) */
  sessionId: string | null;
  /** CN-15: Conductor の様子。turn.start で working、turn.complete で idle */
  conductorWorking: boolean;
  /** 文脈を縮めている最中。そのあいだは起こす文を送らない */
  compacting: boolean;
  /** headless で /compact をプロンプトとして送り、まだ走り終わっていない */
  compactPromptSentAt: number | null;
  /** /compact を送ったときの文脈の大きさ */
  compactTokensBefore: number | null;
  /** 直近のメインのループの応答の入力 (input + cache_creation + cache_read)。状態行が無く context.tokens が空のときの文脈の大きさ */
  lastInputTokens: number | null;
  /** 圧縮できない理由で最後にお知らせに出したもの。同じ理由が続くあいだは繰り返さない */
  compactNoticeReason: string | null;
  /** CN-15: 今のターンが始まった時刻 (ISO) */
  turnStartedAt: string | null;
  /** CN-15: 最後に返事をした時刻 (ISO) */
  turnCompletedAt: string | null;
  /** CN-13: 直近にこのセッションを起こした Console の発言の id (con_)。返事の in_reply_to に使う */
  pendingConsoleReplyTo: string | null;
  /** CN-12: 待ち受けループを始めたかどうか */
  consoleWaitStarted: boolean;
  /** 「まだ届いていない」を Console に出した発言の id */
  staleNoticed: string[];
  /** メインのループで最後にツールを呼び始めた時刻 (ms)。ターンの途中かの判定に使う */
  lastToolCallAt: number | null;
  /** ターンの途中に渡してまだ返事をしていない人間の発言と、渡してからのツールの呼び出しの数 */
  unansweredConsole: { items: { id: string; head: string }[]; callsSince: number };
  /** Worker へ渡すまでに Conductor が自分でした探しの呼び出しの数 (search-guard.ts) */
  searchCalls: number;
  /** lease ごとの検収の参照 (報告のコミットと QT-BRANCH)。active な lease の分だけ持ち、閉じたら消す (search-guard.ts) */
  acceptanceRefs: Record<string, { commits: readonly string[]; branches: readonly string[] }>;
  /** 動いている Worker も「あなた待ち」も無い止まりを差し戻し済みか (idle-stop.ts)。人間の発言か、どれか1つでも出たら戻す */
  idleStopBounced: boolean;
  /** FIX-68: ブリーフに出すタスクの題名 (task_id → 題名) */
  briefTitles: Record<string, string>;
  /** CN-17: セッション開始時に引いた Console の会話と、前のセッションの id */
  consoleContextCache: {
    items: ConsoleConversationItem[];
    previousSessionId: string | null;
    fetched_at: string;
  } | null;
  /** CN-17: 会話の差し込みはセッションの最初のターンだけ */
  consoleContextInjected: boolean;
  /** pool ごとの使用量の記録 (usage-store.ts の PoolUsageEntry)。起動し直した後の最初は Hub から読む */
  poolUsage: Record<string, import("./usage-store.js").PoolUsageEntry>;
  /** 使用量の上限の知らせを出した窓の戻る時刻 (ISO)。同じ上限で二度出さないため */
  usageLimitNotifiedUntil: string | null;
  /** Conductor の様子に出している使用量の上限の戻る時刻 (ISO)。止まっていなければ null */
  conductorUsageLimitUntil: string | null;
  /** 閉じた lease の Worker の常駐を最後に掃除した時刻 (ms) */
  hostSweptAt: number | null;
  /** 重い作業のメモリを最後に見た時刻 (ms) */
  memoryCheckedAt: number | null;
  /** CI の結果の無い PR を最後に洗った時刻 (ms) */
  ciCheckedAt: number | null;
  /** タスクの無い PR を最後に洗った時刻 (ms) */
  orphanPrCheckedAt: number | null;
  /** 未着手のタスクを最後に洗った時刻 */
  unstartedCheckedAt: number | null;
  /** 端末へ知らせ済みの判断のカード・人間待ちタスクの id (セッション内) */
  humanNotified: Set<string>;
  /** エージェントごとの ssh の失敗の連続回数・最後に届いた時刻・要対応を出し済みか (host-alive.ts) */
  hostAlive: Record<string, { fails: number; lastOkAt: number | null; notified: boolean }>;
  /** エージェントの生き死にを最後に確かめた時刻 (ms) */
  hostAliveAt: number | null;
  /** 取り消されたタスクの lease を最後に洗った時刻 (ms) */
  cancelledLeasesAt: number | null;
  /** 走り出さない CI を最後に洗った時刻 (ms) */
  ciQueueCheckedAt: number | null;
  workflowRunCheckedAt: number | null;
  /** 走り出さずに待っている PR の ref (起こしの文に添える) */
  stuckCiPrs: string[];
  /** リポジトリごとの workflow の有無と、確かめた時刻 (ms) */
  repoCi: Record<string, { has: boolean; at: number }>;
  /** self-hosted ランナーを最後に洗った時刻 (ms) */
  runnersCheckedAt: number | null;
  /** G-15: Claude の契約枠を使う agent の id */
  claudeAgentIds: string[];
  /** GitHub の API の上限に当たっていて、戻る時刻 (ms)。戻るまで報告の確かめを延ばす。当たっていなければ null */
  ghRateLimitUntil: number | null;
  /** 上限に当たったことをお知らせに出した戻る時刻 (ms)。同じ上限で二度出さないため */
  ghRateLimitNotifiedUntil: number | null;
}

export const state: ConductorState = {
  eventCursor: "0",
  wakeQueue: emptyWakeQueue(),
  contextCache: null,
  summaryCache: null,
  execStatusCache: {},
  leaseEpoch: {},
  execStatusPending: {},
  publishedArtifactRefs: {},
  restingPolledAt: {},
  leaseMotion: {},
  leaseNudgedAt: {},
  prRework: {},
  reportRetries: {},
  deliverableRetries: {},
  museErrorRetries: {},
  museDoneNoReport: {},
  statusFailures: {},
  sshSetupLastAt: null,
  questionNotified: 0,
  pendingUtterances: [],
  pendingHubWrites: [],
  projectPolicies: {},
  sessionId: null,
  conductorWorking: false,
  compacting: false,
  compactPromptSentAt: null,
  compactTokensBefore: null,
  lastInputTokens: null,
  compactNoticeReason: null,
  turnStartedAt: null,
  turnCompletedAt: null,
  pendingConsoleReplyTo: null,
  consoleWaitStarted: false,
  staleNoticed: [],
  lastToolCallAt: null,
  unansweredConsole: { items: [], callsSince: 0 },
  searchCalls: 0,
  acceptanceRefs: {},
  idleStopBounced: false,
  briefTitles: {},
  consoleContextCache: null,
  consoleContextInjected: false,
  poolUsage: {},
  usageLimitNotifiedUntil: null,
  conductorUsageLimitUntil: null,
  claudeAgentIds: [],
  hostSweptAt: null,
  memoryCheckedAt: null,
  ciCheckedAt: null,
  orphanPrCheckedAt: null,
  unstartedCheckedAt: null,
  humanNotified: new Set<string>(),
  hostAlive: {},
  hostAliveAt: null,
  cancelledLeasesAt: null,
  ciQueueCheckedAt: null,
  workflowRunCheckedAt: null,
  stuckCiPrs: [],
  repoCi: {},
  runnersCheckedAt: null,
  ghRateLimitUntil: null,
  ghRateLimitNotifiedUntil: null,
};

export function runtimeFile(home: string, name: string) {
  return `${state.runtimeDir ?? `${home}/.local/share/quartetto`}/${name}`;
}

export function operationRepository() {
  if (!state.operations)
    throw new Error("connection.json の operations.repository または QT_REPOSITORY が必要です");
  return state.operations.repository;
}
