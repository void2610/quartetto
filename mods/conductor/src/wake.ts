import { limitHandoffOf } from "@quartetto/core/pure/agents-hosts";
import { activityLine, consoleMessageHead } from "@quartetto/core/pure/console";
import { deliverableUrls } from "@quartetto/core/pure/deliverable";
import {
  type AutoPermissionApproval,
  autoPermissionApproval,
} from "@quartetto/core/pure/permission-approval";
import { symptomsDetail } from "./acceptance.js";
import { type AgendaStaleRef, staleAgendaNote } from "./agenda-stale.js";
import { readDeployed } from "./brief.js";
import { closeCancelledTaskLeases } from "./cancelled-leases.js";
// 起床ループ (7.7) と PR 追跡の機械部分 (10節 PR-05)。
// session.start で clock.every を120秒間隔で始める (WK-01)。
// 差分の追加は実物の $.ui.log (末尾への1行追加) で行う。$.session.append は実物にはない。
import type { Caps } from "./caps.js";
import { updateConductorState } from "./console-sync.js";
import { type ConsoleWaitMessage, pickConsoleMessages } from "./console-wait.js";
import { refreshContextCache } from "./context.js";
import { artifactDataWithDeploy, deployWaitingText, syncDeployments } from "./deploy-gate.js";
import { MUSE_ERROR_MESSAGE, MUSE_NUDGE_HEAD } from "./executors/muse.js";
import { NO_REPORT_MESSAGE } from "./executors/verify.js";
import { checkHostsAlive } from "./host-alive.js";
import { sweepStaleHosts } from "./host-sweep.js";
import { hubGet, hubPatch, hubPost, hubPut } from "./hub-client.js";
import { notifyHumanWaits } from "./human-notify.js";
import {
  CI_QUEUE_CHECK_EVERY_MS,
  RUNNER_CHECK_EVERY_MS,
  WORKFLOW_RUN_CHECK_EVERY_MS,
  offlineRunners,
  repoHasCi,
  stuckCiPrs,
  stuckWorkflowRunsOfProjects,
  workflowRunText,
} from "./infra-watch.js";
import {
  COMMAND_STILL_MS,
  type FollowupLike,
  LEASE_STILL_MS,
  NUDGE_REPEAT_MS,
  NUDGE_STILL_MS,
  noteNudged,
  observeMotion,
  stillAction,
  stillText,
  threadContent,
  waitingByFollowup,
  watchSignalPayload,
} from "./lease-motion.js";
import { isOrganizerAgenda, noteConversation, organizerTick } from "./organizer.js";
import { reportKeyOf, reportPayload } from "./report-seen.js";
import { noteRestingPoll, skipRestingPoll } from "./resting-poll.js";
import { maybeSetupSsh } from "./ssh-setup.js";
import { state } from "./state.js";
import { waitsOutsideConductor } from "./task-waiting.js";
import { type SummaryShape, statusLineText } from "./ui.js";
import { usageTicks } from "./usage.js";
import {
  type UnprocessedRequest,
  findUnprocessedInstructions,
  followupContent,
  followupIsDue,
  reconciliationCutoff,
  unprocessedRequestLines,
} from "./utterances.js";
import {
  type EnqueueInput,
  type WakeRecheck,
  armFlush,
  dropQueuedWorkerState,
  enqueue,
  flushWake,
  forgetSeen,
  hasSeen,
  persistWakeQueue,
  registerRestartRefresher,
} from "./wake-queue.js";
import { memoryAlertText, scanMemoryAlerts } from "./workload-budget.js";

/** 起動し直しの起こしに載せる記憶の索引の上限 (conductor-memory 3.5)。本文は検索で引く前提で1件を短く切る */
export const MEMORY_INDEX_MAX_ITEMS = 30;
export const MEMORY_INDEX_MAX_CHARS = 1600;
export const MEMORY_INDEX_LINE_CHARS = 80;

export function memoryIndexLines(
  items: readonly { id: string; kind: string; scope: string; content: string }[],
): string[] {
  const out: string[] = [];
  let used = 0;
  for (const m of items) {
    const body =
      m.content.length > MEMORY_INDEX_LINE_CHARS
        ? `${m.content.slice(0, MEMORY_INDEX_LINE_CHARS)}…`
        : m.content;
    const line = `  - [${m.kind}] ${m.id} (${m.scope}) ${body}`;
    if (out.length >= MEMORY_INDEX_MAX_ITEMS || used + line.length > MEMORY_INDEX_MAX_CHARS) break;
    out.push(line);
    used += line.length;
  }
  const dropped = items.length - out.length;
  if (dropped > 0) out.push(`  - (ほか ${dropped} 件は索引の上限で省略)`);
  return out;
}

export const WAKE_INTERVAL_MS = 120_000;
export const WAKE_ATTENTION_STATES = ["needs_input", "usage_limited", "finished", "failed"];
export const PR_ATTENTION_STATES = ["ci_failing", "changes_requested", "approved"];
/** CI の結果の無い PR を洗う間隔と、CI が無いとみなす長さ */
export const CI_CHECK_EVERY_MS = 30 * 60_000;
export const CI_MISSING_MS = 60 * 60_000;

export interface OpenPrLike {
  ref: string;
  project_id?: string | null;
  updated_at: string;
  task_id?: string | null;
  data?: { ci?: string | null; head_sha?: string | null; title?: string | null };
}

/** Hub が追う PR のうち、いまのコミットで CI の結果が無いまま CI_MISSING_MS を過ぎたもの */
export function prsMissingCi(prs: readonly OpenPrLike[], now: number): OpenPrLike[] {
  return prs.filter((pr) => {
    if (!pr.project_id) return false;
    const ci = pr.data?.ci ?? null;
    if (ci === "passed" || ci === "failed") return false;
    return now - Date.parse(pr.updated_at) >= CI_MISSING_MS;
  });
}

/** タスクの無い PR を洗う間隔と、放っておかれたとみなす長さ */
export const ORPHAN_PR_CHECK_EVERY_MS = 24 * 60 * 60_000;
export const ORPHAN_PR_MS = 7 * 24 * 60 * 60_000;

/** タスクに結びつかないまま ORPHAN_PR_MS 動いていない PR。古い順 */
export function orphanPrs(prs: readonly OpenPrLike[], now: number): OpenPrLike[] {
  return prs
    .filter((pr) => !pr.task_id && now - Date.parse(pr.updated_at) >= ORPHAN_PR_MS)
    .sort((a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at));
}

/** 未着手のタスクを洗う間隔と、Worker が付かないまま放っておかれたとみなす長さ */
export const UNSTARTED_CHECK_EVERY_MS = 30 * 60_000;
export const UNSTARTED_MS = 2 * 60 * 60_000;
// 人間の答えを受けて作ったタスクは、すぐ動かす約束なので短く見る
export const UNSTARTED_ANSWERED_MS = 30 * 60_000;
// 条件待ちの条件は書いた時の見立てで、後の人間の発言で消えても誰も見直さないので、この長さで見直させる
export const UNSTARTED_CONDITION_MS = 6 * 60 * 60_000;
/** 同じ顔ぶれが残っても、この間隔で起こし直す */
export const UNSTARTED_REPEAT_MS = 2 * 60 * 60_000;

export interface OpenTaskLike {
  id: string;
  title?: string;
  status?: string;
  updated_at: string;
  data?: {
    waiting_on?: string | null;
    condition?: string | null;
    after_task?: string | null;
    answer?: string | null;
  } | null;
}

/** 未着手 (open) のまま放っておかれたタスク。古い順。人間を待つもの (知らせが拾う) と人間が止めたものは除く。
 * unfinished は済んでいないタスクの id。条件待ちで data.after_task が済んでいなければ起こさず、済んでいればすぐ起こす */
export function unstartedTasks(
  tasks: readonly OpenTaskLike[],
  now: number,
  unfinished: ReadonlySet<string> = new Set(),
): OpenTaskLike[] {
  return tasks
    .filter((task) => {
      if (task.status !== undefined && task.status !== "open") return false;
      if (waitsOutsideConductor(task)) return false;
      const waitingOn = task.data?.waiting_on;
      const after = waitingOn === "condition" ? task.data?.after_task : undefined;
      if (after) return !unfinished.has(after);
      const limit =
        waitingOn === "condition"
          ? UNSTARTED_CONDITION_MS
          : task.data?.answer
            ? UNSTARTED_ANSWERED_MS
            : UNSTARTED_MS;
      return now - Date.parse(task.updated_at) >= limit;
    })
    .sort((a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at));
}

/** 起こしの1行に載せるタスクの名前。条件待ちは、見直す条件を添える */
export function unstartedLabel(task: OpenTaskLike): string {
  const name = `${task.title ?? task.id}（${task.id}）`;
  const condition = task.data?.waiting_on === "condition" ? task.data.condition : undefined;
  const after = task.data?.waiting_on === "condition" ? task.data.after_task : undefined;
  const done = after ? `（先の ${after} が済んだ）` : "";
  return condition ? `${name}［条件待ち${done}：${condition}］` : name;
}

/** 起動し直した後に記録の無い lease の「この状態になった時刻」。finished は最後に動いた時刻で、ほかは分からない */
export function restartedSince(status: {
  state: string;
  last_activity_at?: string | null;
}): string | undefined {
  return status.state === "finished" ? (status.last_activity_at ?? undefined) : undefined;
}

export { reportKeyOf } from "./report-seen.js";

export interface LeaseActivity {
  activity_text: string | null;
  last_activity_at: string | null;
}

/**
 * status から Hub へ送る「いまの作業の1行・最後の動き」を決める。
 * - 作業の1行: working のときだけ note から作る (Muse はスレッドの最後の発言、claude-local は最新の発言)。
 *   note が無いときは前回の1行を保つ (消さない)。
 * - 最後の動き: アダプターが last_activity_at を返せばそれ。無くて1行が変わったら、いま変わったとみなす。
 *   muse の停滞検知が持つ since (中身が変わらなくなった時刻) があればそれを優先する。
 */
export function leaseActivityFor(
  status: { state: string; note?: string; last_activity_at?: string },
  prev: { activityText?: string; lastActivityAt?: string } | undefined,
  now: Date,
  stallSince?: string,
): LeaseActivity {
  const line = status.state === "working" ? activityLine(status.note) : null;
  const activity_text = line ?? prev?.activityText ?? null;
  let last_activity_at: string | null = status.last_activity_at ?? stallSince ?? null;
  if (!last_activity_at && line && line !== prev?.activityText) {
    last_activity_at = now.toISOString();
  }
  if (!last_activity_at) last_activity_at = prev?.lastActivityAt ?? null;
  return { activity_text, last_activity_at };
}

/** 変わったときだけ Hub の lease へ activity を送り、キャッシュにも反映する。失敗しても見回りは止めない */
async function reportLeaseActivity(
  caps: Caps,
  hubUrl: string,
  leaseId: string,
  status: { state: string; note?: string; last_activity_at?: string },
  now: Date,
  stallSince?: string,
): Promise<void> {
  const prev = state.execStatusCache[leaseId];
  const activity = leaseActivityFor(status, prev, now, stallSince);
  const changed =
    activity.activity_text !== (prev?.activityText ?? null) ||
    activity.last_activity_at !== (prev?.lastActivityAt ?? null);
  state.execStatusCache = {
    ...state.execStatusCache,
    [leaseId]: {
      ...prev,
      activityText: activity.activity_text ?? undefined,
      lastActivityAt: activity.last_activity_at ?? undefined,
    },
  };
  if (!changed) return;
  if (activity.activity_text === null && activity.last_activity_at === null) return;
  await hubPatch(caps.fetch, hubUrl, `/v1/leases/${leaseId}`, activity).catch(() => undefined);
}

/**
 * Worker が途中で公開した Artifact を、タスクの成果物 (kind: doc) として Hub へ載せる。
 * 載せた URL は lease ごとに覚えて2回目からは送らない (artifacts は (kind, ref) で一意なので、
 * 起動し直して覚えが消えても重複はしない)。Hub に届かなくても見回りは止めない
 */
export async function reportPublishedArtifacts(
  caps: Caps,
  hubUrl: string,
  lease: { id: string; task_id: string | null },
  artifacts: readonly { ref: string; title?: string }[] | undefined,
): Promise<void> {
  if (!artifacts || artifacts.length === 0) return;
  const sent = new Set(state.publishedArtifactRefs[lease.id] ?? []);
  for (const artifact of artifacts) {
    if (!artifact.ref || sent.has(artifact.ref)) continue;
    const ok = await hubPut(caps.fetch, hubUrl, "/v1/artifacts", {
      kind: "doc",
      ref: artifact.ref,
      task_id: lease.task_id,
      lease_id: lease.id,
    }).then(
      () => true,
      () => false,
    );
    if (!ok) continue;
    sent.add(artifact.ref);
    state.publishedArtifactRefs = {
      ...state.publishedArtifactRefs,
      [lease.id]: [...sent],
    };
  }
}

/**
 * 済んだ報告の成果物 (pr と URL の artifacts) を、タスクの成果物として Hub へ載せる。
 * 載せた ref は lease ごとに覚えて2回目からは送らない (reportPublishedArtifacts と同じ控えを使う)
 */
export async function reportDeliverables(
  caps: Caps,
  hubUrl: string,
  lease: { id: string; task_id: string | null },
  report:
    | {
        pr?: string | null;
        artifacts?: readonly { kind?: string | null; ref?: string | null }[] | null;
      }
    | undefined,
): Promise<void> {
  const urls = deliverableUrls(report);
  if (urls.length === 0) return;
  const sent = new Set(state.publishedArtifactRefs[lease.id] ?? []);
  for (const url of urls) {
    // quartetto のコミットは面の判定を付けて登録する。判定が変わったら送り直せるよう控えの鍵に判定も入れる
    const data = await artifactDataWithDeploy(
      caps.processRun,
      caps.sessionRoot?.() ?? null,
      url.kind,
      url.ref,
    );
    const sentKey = data ? `${url.ref}|${JSON.stringify(data.deploy)}` : url.ref;
    if (sent.has(sentKey)) continue;
    const ok = await hubPut(caps.fetch, hubUrl, "/v1/artifacts", {
      kind: url.kind,
      ref: url.ref,
      task_id: lease.task_id,
      lease_id: lease.id,
      ...(data ? { data } : {}),
    }).then(
      () => true,
      () => false,
    );
    if (!ok) continue;
    sent.add(sentKey);
    state.publishedArtifactRefs = {
      ...state.publishedArtifactRefs,
      [lease.id]: [...sent],
    };
  }
}

/** Muse は裏で走らせたコマンドの結果が自動で届くのを待ち続けて止まることがある */
/** Muse 側の応答エラーが続いた回数の上限。これに達したら Conductor を起こす */
export const MUSE_ERROR_WAKE_COUNT = 3;
/** Muse 側の応答エラーを見たとき、mod が Conductor を起こさずに自分で送る続きの催促 */
export const MUSE_ERROR_RETRY_TEXT = "前の応答がエラーで途切れました。続きから進めてください";
export function museNudgeText(minutes: number): string {
  return `${MUSE_NUDGE_HEAD}発言も作業中の表示も手順も${minutes}分変わらないので、見回りに来ました。作業は止めていません。走らせていたコマンドの出力と終了状態を直接見て、続きから進めてください。結果が自動で届くのを待たないでください。長いコマンドは出力をファイルに書かせて裏で走らせ、そのファイルを見に行ってください。止まる必要があるなら、何を待っているかを1行で返してください。`;
}
export const MUSE_NUDGE_TEXT = museNudgeText(NUDGE_STILL_MS / 60_000);
/** 急かしが届かなかったときの起こしの文。承認の求めが出ている間は送信が止まる
 *  (2026-12-12 実測: パネル「承認が必要です」で急かしが30秒たっても会話に現れなかった) ので、
 *  文を送り直すのではなく承認で答えるよう書く。パネルの表示だけでは、どのスレッドの求めかは分からない */
export function museNudgeFailedText(input: {
  label: string;
  waitedMinutes: number;
  failed: string;
  panelStatus?: string | null;
  approvalWaiting?: boolean;
}): string {
  if (input.approvalWaiting || input.panelStatus?.includes("承認が必要")) {
    return `${input.label}は承認の求めが出ていて急かしの文が届きませんでした（${input.failed}）。文を送り直さず、qt_exec_send(approve: true) で答える。どのスレッドの求めかはパネルの表示だけでは分からない`;
  }
  return `${input.label}が${input.waitedMinutes}分動かないため mod が急かしましたが、届きませんでした（${input.failed}）。Worker の最新の発言を読み、次の手を決める`;
}
/** 実行中のコマンドを止めずに送る急かし。Muse はコマンドの区切りで読む */
export function museRunningNudgeText(minutes: number): string {
  return `${MUSE_NUDGE_HEAD}コマンドの実行が${minutes}分続いていますが、止めていません。このコマンドが終わったら、出力と終了状態を直接見て、続きから進めてください。結果が自動で届くのを待たないでください。長いコマンドは出力をファイルに書かせて裏で走らせ、そのファイルを見に行ってください。止まる必要があるなら、何を待っているかを1行で返してください。`;
}
/** WK-08: status の失敗がこの回数続いたら起こす */
export const STATUS_FAILURE_LIMIT = 2;
/** FIX-62: needs_input / failed への変化は、この回数続けて同じ状態を見てから記録・通知する (見回り2分間隔で最大4分の遅れ) */
export const STATUS_CONFIRM_COUNT = 2;
/** WK-08: 同じ失敗の文で起こし直すまでの間隔 */
export const STATUS_FAILURE_REWAKE_MS = 30 * 60_000;
const STATUS_ERROR_HEAD = 200;

/** PR-05: 差し戻しがこの回数を超えたら人間に判断を仰ぐ */
export const REWORK_LIMIT = 3;
/** FIX-11: 報告が無い Worker へやり直しを求める上限 */
export const REPORT_RETRY_LIMIT = 2;
export const REPORT_RETRY_TEXT =
  "最後の応答に qt-report ブロックがありませんでした。作業が終わっている場合は、指示書の「# 報告」の形式で qt-report を書いて報告し直してください。まだ終わっていない場合は、その旨を status: needs_input の qt-report で報告してください。";

/** 指示書の「# 報告」は Worker の文脈が縮むと消えるので、読めなかった理由と JSON の形を添えて送る */
export function reportRetryText(question: string | undefined): string {
  const detail = (question ?? "").split(NO_REPORT_MESSAGE)[1]?.replace(/^。/, "").trim();
  return detail ? `${REPORT_RETRY_TEXT}\n${detail}` : REPORT_RETRY_TEXT;
}

/** 成果物を求める前に Hub へ残す報告の長さの上限 */
export const REPORT_SUMMARY_MAX = 4000;
/** 完了の関門: 済んだ報告に成果物の URL が無いときの問いと、Worker へ送り直す文 (同じ文を使う) */
export const NO_DELIVERABLE_MESSAGE =
  "完了の報告に成果物の URL がありません。コードの作業は PR かコミットの URL、調べ物は Artifact などのリンクを artifacts に入れて、報告を出し直してください。押してもサービスの入口が開くだけの URL は数えません。Diversion のコミットは https://app.diversion.dev/repo/<dv.repo.…>/commit/<dv.commit.N>/view の形で書いてください";
/** 調べ物と文書の報告は Conductor が Artifact にする決まりなので、URL が無くても Worker へ送り返さない */
export const CONDUCTOR_PUBLISH_WORK_KINDS: readonly string[] = ["research", "docs"];
export const CONDUCTOR_PUBLISH_MESSAGE =
  "調べ物の報告に成果物の URL がありません（Worker へは送り返していません）。報告の本文を Conductor が Artifact にし、kind: doc でタスクの成果物に付けてください。付けるとタスクが完了になります";

interface HubEvent {
  seq: number;
  type: string;
  task_id: string | null;
  lease_id: string | null;
  payload: Record<string, unknown>;
}

export interface ActiveLease {
  id: string;
  executor_id: string;
  project_id: string;
  task_id: string | null;
  acquired_at?: string;
  host_id?: string | null;
  external_ref?: { work_kind?: string } | null;
}

export interface WakeDeps {
  /** WK-03: アダプターの status 取得 (もう1台の Mac で差し込む)。未設定なら Hub イベントだけで回す */
  getExecStatus?: (lease: ActiveLease) => Promise<{
    state: string;
    questions?: string[];
    note?: string;
    reason?: string;
    last_activity_at?: string;
    published_artifacts?: { ref: string; title?: string }[];
    stop_visible?: boolean | null;
    busy?: boolean | null;
    panel_status?: string | null;
    panel_state?: "unknown";
    last_message_head?: string | null;
    thread_open_items?: number | null;
    panel_active_last?: string | null;
    report?: {
      status?: string;
      summary?: string;
      pr?: string | null;
      branch?: string | null;
      questions?: string[];
      artifacts?: { kind: string; ref: string }[];
    };
    observed_epoch?: number;
    observed_at?: number;
    deliverable_waiting?: boolean;
    approval_waiting?: boolean;
    permission_request?: string;
    permission_chat_title?: string;
  } | null>;
  /** FIX-11: 報告のやり直しを求める送信 (register が差し込む) */
  sendExec?: (lease: ActiveLease, text: string) => Promise<void>;
  /**
   * 自動で押してよい表に合う承認を、Conductor を起こさずに押す (register が差し込む)。
   * 押したサイドチャットの見出しが分かれば返す。押せなければ例外にする
   */
  approveAutoExec?: (
    lease: ActiveLease,
    approval: AutoPermissionApproval,
  ) => Promise<{ chat_title: string | null }>;
  /** 停滞した Worker へ作業を止めずに送る急かし。無ければ sendExec で送る */
  nudgeExec?: (lease: ActiveLease, text: string) => Promise<void>;
}

export interface WakeTickResult {
  appended: number;
  woke: boolean;
  notified: boolean;
  resent: number;
}

/** Worker の状態の変化を控えに入れる。同じ状態を2度は起こさない (起動し直しをまたいでも) */
/** 起こしの Worker の節の1行に添える中身。判断材料の問いと、落ちた理由 (実行先に届かないなど) を文ごと入れる */
export function workerStateDetail(
  status: {
    state: string;
    questions?: string[];
    reason?: string;
    report?: { status?: string; summary?: string };
    deliverable_waiting?: boolean;
    approval_waiting?: boolean;
  },
  agentKind?: string,
): string {
  if (status.approval_waiting) {
    return `（承認待ち：${(status.questions ?? []).join(" / ")}）`;
  }
  if (status.deliverable_waiting) {
    return `（成果物待ち：${(status.questions ?? []).join(" / ")}）`;
  }
  if (status.state === "needs_input" && (status.questions ?? []).length > 0) {
    return `：${(status.questions ?? []).join(" / ")}`;
  }
  if (status.state === "failed" && status.reason) return `：${status.reason}`;
  if (status.state === "finished" && status.report) {
    const head = (status.report.summary ?? "").split("\n")[0]?.slice(0, 120) ?? "";
    return `（報告 ${status.report.status ?? ""}${head ? `：${head}` : ""}）`;
  }
  const handoff = status.state === "usage_limited" && agentKind ? limitHandoffOf(agentKind) : null;
  if (handoff) {
    return `：枠が戻るのを待たず、qt_exec_cancel で閉じ、進み具合を書き添えて続きを同じ台の ${handoff} に渡す（人間の決まり）`;
  }
  return "";
}

function enqueueWorkerState(
  lease: string,
  label: string,
  st: string,
  detail: string,
  now: number,
  options: { reportKey?: string; action?: string } = {},
): void {
  const seen = options.reportKey
    ? `wstate:${lease}:${st}:${options.reportKey}`
    : `wstate:${lease}:${st}`;
  if (hasSeen(seen)) return;
  forgetSeen(`wstate:${lease}:`);
  enqueue(
    {
      kind: "worker",
      ref: lease,
      action: options.action ?? st,
      category: WAKE_ATTENTION_STATES.includes(st) ? "attention" : "info",
      text: `${label} ${st}${detail}`,
      dedupe: seen,
      replaceRef: true,
      recheck: {
        check: "worker-state",
        refs: [lease],
        state: st,
        ...(options.reportKey ? { reportKey: options.reportKey } : {}),
      },
    },
    now,
  );
}

/** WK-02: セッション開始時の cursor は Hub の最新の seq にする */
export async function initEventCursor(caps: Caps, hubUrl: string): Promise<void> {
  let cursor = 0;
  for (;;) {
    const out = (await hubGet(caps.fetch, hubUrl, "/v1/events", {
      after: String(cursor),
      limit: "500",
    })) as { items?: HubEvent[] };
    const items = out.items ?? [];
    if (items.length === 0) break;
    cursor = Math.max(cursor, ...items.map((e) => e.seq));
    if (items.length < 500) break;
  }
  state.eventCursor = String(cursor);
}

export async function wakeTick(
  caps: Caps,
  hubUrl: string,
  deps: WakeDeps = {},
  now: Date = new Date(),
): Promise<WakeTickResult> {
  const result: WakeTickResult = { appended: 0, woke: false, notified: false, resent: 0 };
  const fetch = caps.fetch;

  // CN-15: 起床ループの各回に Conductor の様子 (heartbeat) を更新する
  await updateConductorState(fetch, hubUrl, {
    state: state.conductorWorking ? "working" : "idle",
    now,
  }).catch(() => undefined);

  // 人間の手の作業・判断のカードは、端末へ知らせる (夜中も止めない)
  await notifyHumanWaits(caps, hubUrl).catch(() => undefined);

  // UT-02: 積んでいた発言を再送する
  const pending = state.pendingUtterances;
  if (pending.length > 0) {
    const remaining: typeof pending = [];
    for (const utterance of pending) {
      try {
        await hubPost(fetch, hubUrl, "/v1/utterances", utterance);
        result.resent += 1;
      } catch {
        remaining.push(utterance);
      }
    }
    state.pendingUtterances = remaining;
  }

  // conductor-memory: 分類と登録の失敗の再送用の控えを再送する
  if (state.pendingHubWrites.length > 0) {
    const remainingWrites: typeof state.pendingHubWrites = [];
    for (const w of state.pendingHubWrites) {
      try {
        if (w.method === "PATCH") await hubPatch(fetch, hubUrl, w.path, w.body);
        else await hubPost(fetch, hubUrl, w.path, w.body);
        result.resent += 1;
      } catch {
        remainingWrites.push(w);
      }
    }
    state.pendingHubWrites = remainingWrites;
  }

  // conductor-memory: 起こしのついでに文脈のキャッシュを取り直す (セッション途中で増えた memory を反映する)
  await refreshContextCache(fetch, hubUrl).catch(() => undefined);

  // RL-07: SSH 証明書の取り直し (前回から50分以上空いているときだけ動く)
  await maybeSetupSsh(caps, hubUrl).catch(() => undefined);

  const t = now.getTime();
  const add = (input: EnqueueInput): void => {
    enqueue(input, t);
  };
  const appendLines: string[] = [];
  const info = (
    kind: string,
    ref: string,
    action: string,
    text: string,
    recheck?: WakeRecheck,
  ): void => {
    appendLines.push(text);
    add({ kind, ref, action, category: "info", text, ...(recheck ? { recheck } : {}) });
  };
  const leaseOpen = (lease: string): WakeRecheck => ({ check: "lease-open", refs: [lease] });

  // WK-02: イベントを読む
  const cursor = Number(state.eventCursor ?? "0") || 0;
  const eventsOut = (await hubGet(fetch, hubUrl, "/v1/events", {
    after: String(cursor),
    limit: "500",
  }).catch(() => ({ items: [] as HubEvent[] }))) as { items?: HubEvent[] };
  let maxSeq = cursor;
  for (const ev of eventsOut.items ?? []) {
    maxSeq = Math.max(maxSeq, ev.seq);
    if (ev.type === "worker.status") {
      // mod が status の見回りから書いた分は、見回りの側で控えに入れ済み (同じ変化を2つの出どころから拾わない)
      if (ev.payload.source === "mod") continue;
      const st = String(ev.payload.state ?? "");
      const lease = ev.lease_id ?? "";
      appendLines.push(`Worker の状態が変わりました: ${lease} → ${st}`);
      enqueueWorkerState(lease, lease, st, "", t);
    } else if (ev.type === "artifact" && ev.payload.kind === "pr") {
      const to = String(ev.payload.to ?? "");
      const ref = String(ev.payload.ref ?? "");
      if (!(PR_ATTENTION_STATES.includes(to) || to === "merged" || to === "closed")) continue;
      appendLines.push(`PR ${ref} が ${to} になりました`);
      // PR-06: 起こすのは task_id のある PR だけ。task_id のない PR (人間が作ったものなど) はお知らせ
      add({
        kind: "pr",
        ref,
        action: to,
        category: ev.task_id ? "attention" : "info",
        text: `${ref} ${to}${ev.lease_id ? `（${ev.lease_id}）` : ""}${ev.task_id ? "" : "（task なし）"}`,
        dedupe: `pr:${ref}:${to}:${ev.seq}`,
        replaceRef: true,
        ...(PR_ATTENTION_STATES.includes(to)
          ? { recheck: { check: "pr-state", refs: [ref], state: to } }
          : {}),
      });
      // PR-05: 差し戻しが3回を超えたら question_to_human を登録する
      if (ev.task_id && (to === "ci_failing" || to === "changes_requested")) {
        const counts = { ...state.prRework };
        counts[ref] = (counts[ref] ?? 0) + 1;
        state.prRework = counts;
        if (counts[ref] === REWORK_LIMIT + 1) {
          await hubPost(fetch, hubUrl, "/v1/agenda", {
            kind: "question_to_human",
            content: `PR ${ref} の差し戻しが${REWORK_LIMIT}回を超えました。判断をお願いします`,
            ref,
          }).catch(() => undefined);
        }
      }
    } else if (ev.type === "pr.ci" && ev.payload.ci === "passed") {
      const ref = String(ev.payload.ref ?? "");
      appendLines.push(`PR ${ref} の CI が通りました`);
      // レビューの無いリポジトリでは CI の通過がマージ可の合図なので、タスクの PR なら人間に伝えるため起こす
      add({
        kind: "pr",
        ref,
        action: "ci_passed",
        category: ev.task_id ? "attention" : "info",
        text: `${ref} の CI が通った${ev.task_id ? "（差分を確かめてマージ可を伝える）" : "（task なし）"}`,
        dedupe: `pr:${ref}:ci_passed:${ev.seq}`,
        replaceRef: true,
      });
    } else if (ev.type === "task.cancelled" && ev.task_id) {
      // Console で人間がタスクを消しても Worker は動き続けるので、閉じるのは Conductor に任せる
      const attached = (await hubGet(fetch, hubUrl, "/v1/leases", {
        status: "active",
        task_id: ev.task_id,
      }).catch(() => ({ items: [] }))) as { items?: ActiveLease[] };
      for (const lease of attached.items ?? []) {
        add({
          kind: "worker",
          ref: lease.id,
          action: "task_cancelled",
          category: "attention",
          text: `取り消したタスク ${ev.task_id} に Worker ${lease.id}（${lease.executor_id}）が付いたまま。qt_exec_cancel で閉じる`,
          dedupe: `task-cancelled:${ev.task_id}:${lease.id}`,
          recheck: leaseOpen(lease.id),
        });
      }
    } else if (
      ev.type === "task.status" &&
      ev.payload.reason === "no_deliverable" &&
      ev.payload.to === "interrupted" &&
      ev.task_id
    ) {
      add({
        kind: "task",
        ref: ev.task_id,
        action: "no_deliverable",
        category: "attention",
        text: `タスク ${ev.task_id} は成果物の URL が無いので完了にしていません。成果物の URL を登録するか、Worker に報告を出し直させる`,
        dedupe: `task-no-deliverable:${ev.task_id}:${ev.seq}`,
        recheck: { check: "task-status", refs: [ev.task_id], state: "interrupted" },
      });
    } else if (ev.type === "project.repo_changed") {
      // 未デプロイはいまの状態に出るので、Conductor がその場ですることは無い
      const repo = String(ev.payload.repo ?? "");
      info("repo", repo, "changed", `リポジトリに変化がありました: ${repo}`);
    }
  }
  state.eventCursor = String(maxSeq);

  // CI の走っていない PR は人間に見せる前に Conductor が CI を走らせる。
  // 順番待ちのまま走り出さない CI (ランナー・実行先の落ち) は5分おきに、Hub の記録で絞った PR だけ GitHub に問う
  const ciMissingDue = !state.ciCheckedAt || t - state.ciCheckedAt >= CI_CHECK_EVERY_MS;
  const ciQueueDue =
    !state.ciQueueCheckedAt || t - state.ciQueueCheckedAt >= CI_QUEUE_CHECK_EVERY_MS;
  const workflowRunDue =
    !state.workflowRunCheckedAt || t - state.workflowRunCheckedAt >= WORKFLOW_RUN_CHECK_EVERY_MS;
  const orphanDue =
    !state.orphanPrCheckedAt || t - state.orphanPrCheckedAt >= ORPHAN_PR_CHECK_EVERY_MS;
  if (ciMissingDue || ciQueueDue || workflowRunDue || orphanDue) {
    const prsOut = (await hubGet(fetch, hubUrl, "/v1/prs", { state: "open" }).catch(() => ({
      items: [],
    }))) as { items?: OpenPrLike[] };
    if (orphanDue) {
      state.orphanPrCheckedAt = t;
      const orphans = orphanPrs(prsOut.items ?? [], t);
      if (orphans.length > 0) {
        const head = orphans
          .slice(0, 5)
          .map(
            (pr) =>
              `${pr.ref}「${pr.data?.title ?? ""}」（最後に動いた日 ${pr.updated_at.slice(0, 10)}）`,
          )
          .join("、");
        add({
          kind: "pr",
          ref: "prs#orphan",
          action: "orphan_prs",
          category: "attention",
          text: `タスクに結びつかないまま7日以上動いていない PR が ${orphans.length} 件：${head}${orphans.length > 5 ? " ほか" : ""}。タスクにして続けるか、閉じるかを決める`,
          dedupe: `prs-orphan:${orphans.map((pr) => pr.ref).join(",")}`,
          replaceRef: true,
        });
      }
    }
    if (ciMissingDue) {
      state.ciCheckedAt = t;
      for (const pr of prsMissingCi(prsOut.items ?? [], t)) {
        if (!(await repoHasCi(caps, pr.ref.split("#")[0] ?? "", t, state.repoCi))) continue;
        add({
          kind: "pr",
          ref: `${pr.ref}#ci`,
          action: "ci_missing",
          category: "attention",
          text: `${pr.ref} のいまのコミットで CI の結果がありません。CI を走らせる`,
          dedupe: `ci-missing:${pr.ref}:${pr.data?.head_sha ?? ""}`,
        });
      }
    }
    if (ciQueueDue) {
      state.ciQueueCheckedAt = t;
      const stuck = await stuckCiPrs(caps, prsOut.items ?? [], t);
      state.stuckCiPrs = stuck.map((p) => p.ref);
      for (const p of stuck) {
        add({
          kind: "pr",
          ref: `${p.ref}#ci-queued`,
          action: "ci_queued",
          category: "attention",
          text: `${p.ref} の CI が順番待ちのまま走り出しません（${p.queued.slice(0, 3).join("、")}）。ランナー・実行先が落ちていないか確かめる`,
          dedupe: `ci-queued:${p.ref}:${p.queued.join(",")}`,
        });
      }
    }
    if (workflowRunDue) {
      // main の push や check run の無い pending も拾う。PR の check run で既に出した待ちは重ねない
      state.workflowRunCheckedAt = t;
      // Hub の state=open は ci_failing・approved などを含まないので、要対応の PR を足してマージ・クローズされていない PR にする
      const attention = (await hubGet(fetch, hubUrl, "/v1/prs", { needs_attention: "1" }).catch(
        () => ({ items: [] }),
      )) as { items?: OpenPrLike[] };
      const openRefs = new Set(
        [...(prsOut.items ?? []), ...(attention.items ?? [])].map((p) => p.ref),
      );
      const runs = (
        await stuckWorkflowRunsOfProjects(caps, hubUrl, openRefs, t).catch(() => [])
      ).filter((r) => !(r.prRef && state.stuckCiPrs.includes(r.prRef) && !r.cancelReason));
      if (runs.length > 0) {
        add({
          kind: "ci",
          ref: "actions#queued",
          action: "workflow_queued",
          category: "attention",
          text: workflowRunText(runs),
          dedupe: `workflow-queued:${runs.map((r) => `${r.repo}:${r.id}:${r.status}`).join(",")}`,
          replaceRef: true,
        });
      }
    }
  }
  const waitingPrs = (): string =>
    state.stuckCiPrs.length > 0 ? `。待っている PR：${state.stuckCiPrs.join("、")}` : "";

  // self-hosted ランナーが落ちていれば、CI が走らなくなる前に起こす (30分おき)
  if (!state.runnersCheckedAt || t - state.runnersCheckedAt >= RUNNER_CHECK_EVERY_MS) {
    state.runnersCheckedAt = t;
    const down = await offlineRunners(caps, hubUrl).catch(() => [] as string[]);
    if (down.length > 0) {
      add({
        kind: "runner",
        ref: "runners#offline",
        action: "offline",
        category: "attention",
        text: `self-hosted ランナーが offline：${down.join("、")}${waitingPrs()}。立て直す`,
        dedupe: `runner-offline:${down.join(",")}`,
        replaceRef: true,
      });
    }
  }

  // 中断のまま残ったタスクは、続けるか取り消すかを Conductor が決める (人間に「止まっている」と見せない)
  const interruptedOut = (await hubGet(fetch, hubUrl, "/v1/tasks", {
    status: "interrupted",
  }).catch(() => ({ items: [] }))) as {
    items?: (Omit<OpenTaskLike, "updated_at"> & { updated_at?: string })[];
  };
  for (const task of (interruptedOut.items ?? []).filter((t) => !waitsOutsideConductor(t))) {
    add({
      kind: "task",
      ref: task.id,
      action: "interrupted",
      category: "attention",
      text: `タスクが中断のまま：${task.title ?? task.id}（${task.id}）。続けるか取り消す`,
      dedupe: `task-interrupted:${task.id}:${task.updated_at ?? ""}`,
      recheck: { check: "task-status", refs: [task.id], state: "interrupted" },
    });
  }

  // デプロイ待ちのタスクは、出すまで完了にならない。手元の記録と Hub を突き合わせてから要対応に出す
  const deployRoot = caps.sessionRoot?.() ?? null;
  if (deployRoot) {
    const waiting = await syncDeployments(
      caps,
      hubUrl,
      deployRoot,
      await readDeployed(caps).catch(() => ({})),
    ).catch(() => []);
    if (waiting.length > 0) {
      add({
        kind: "task",
        ref: "tasks#deploy-waiting",
        action: "deploy_waiting",
        category: "attention",
        text: `デプロイ待ちのタスクが ${waiting.length} 件：${deployWaitingText(waiting)}。面のデプロイ (deploy:hub / deploy:console) で出す`,
        dedupe: `tasks-deploy-waiting:${waiting.map((task) => `${task.task_id}:${task.surfaces.join("+")}`).join(",")}:${Math.floor(t / UNSTARTED_REPEAT_MS)}`,
        replaceRef: true,
        recheck: {
          check: "task-status",
          refs: waiting.map((task) => task.task_id),
          state: "deploy_waiting",
        },
      });
    }
  }

  // 依存の無い作業を1台に積んで放っておかないよう、Worker の付いていない未着手のタスクを Conductor に配らせる
  if (!state.unstartedCheckedAt || t - state.unstartedCheckedAt >= UNSTARTED_CHECK_EVERY_MS) {
    state.unstartedCheckedAt = t;
    const openOut = (await hubGet(fetch, hubUrl, "/v1/tasks", { status: "open" }).catch(() => ({
      items: [],
    }))) as { items?: OpenTaskLike[] };
    const unfinished = new Set(
      [...(openOut.items ?? []), ...(interruptedOut.items ?? [])].map((task) => task.id),
    );
    // 先のタスクを待つ条件待ちがあるときだけ、動いているタスクも引く
    if ((openOut.items ?? []).some((task) => task.data?.after_task)) {
      for (const status of ["in_progress", "waiting", "review", "deploy_waiting"]) {
        const out = (await hubGet(fetch, hubUrl, "/v1/tasks", { status }).catch(() => ({
          items: [],
        }))) as { items?: { id: string }[] };
        for (const task of out.items ?? []) unfinished.add(task.id);
      }
    }
    const idle = unstartedTasks(openOut.items ?? [], t, unfinished);
    if (idle.length > 0) {
      const head = idle.slice(0, 5).map(unstartedLabel).join("、");
      add({
        kind: "task",
        ref: "tasks#unstarted",
        action: "unstarted",
        category: "attention",
        text: `Worker の付いていない未着手のタスクが ${idle.length} 件：${head}${idle.length > 5 ? " ほか" : ""}。条件待ちは条件がまだ要るかを見直し、空いている実行先へ配るか、取り消す`,
        dedupe: `tasks-unstarted:${idle.map((task) => task.id).join(",")}:${Math.floor(t / UNSTARTED_REPEAT_MS)}`,
        replaceRef: true,
        recheck: { check: "task-status", refs: idle.map((task) => task.id), state: "open" },
      });
    }
  }

  // WK-03: 有効な lease ごとにアダプターの status を呼び、前回と変わっていれば記録する
  if (deps.getExecStatus) {
    const leasesOut = (await hubGet(fetch, hubUrl, "/v1/leases", { status: "active" }).catch(
      () => ({
        items: [] as ActiveLease[],
      }),
    )) as { items?: ActiveLease[] };
    // 急かすのは、作業中は送った文を読まない Muse だけ (止めてから送る)
    const kindById = new Map<string, string>();
    if ((leasesOut.items ?? []).length > 0) {
      const execOut = (await hubGet(fetch, hubUrl, "/v1/executors").catch(() => ({
        items: [] as { id: string; kind?: string }[],
      }))) as { items?: { id: string; kind?: string }[] };
      for (const e of execOut.items ?? []) if (e.kind) kindById.set(e.id, e.kind);
    }
    // 見張りの手を lease の出来事に残し、Console の経過に出す。書けなければ次の見回りで送り直す
    const recordWatch = async (
      lease: ActiveLease,
      action: string,
      detail: string,
      extra: Record<string, unknown> = {},
    ): Promise<void> => {
      const body = {
        type: "lease.watch",
        lease_id: lease.id,
        task_id: lease.task_id,
        payload: { action, detail, ...extra },
      };
      await hubPost(fetch, hubUrl, "/v1/events", body).catch(() => {
        state.pendingHubWrites = [
          ...state.pendingHubWrites,
          { method: "POST", path: "/v1/events", body },
        ];
      });
    };
    const watchStill = async (
      lease: ActiveLease,
      label: string,
      kind: string | undefined,
      workerState: string,
      content: string,
    ): Promise<void> => {
      const nudge = deps.nudgeExec ?? deps.sendExec;
      const act = stillAction(
        lease.id,
        now,
        kind === "muse" && workerState === "working" && nudge !== undefined,
        kind === "muse" || kind === undefined ? workerState : undefined,
      );
      if (act?.kind === "defer") {
        // 同じ停滞では1回だけ残す。書けなければ控えに入れて次の見回りで送り直す
        const m = state.leaseMotion[lease.id];
        if (m && m.urgeDeferredFor !== act.since) {
          state.leaseMotion = {
            ...state.leaseMotion,
            [lease.id]: { ...m, urgeDeferredFor: act.since },
          };
          const body = {
            type: "worker.urge_deferred",
            lease_id: lease.id,
            task_id: lease.task_id,
            payload: { lease_id: lease.id, ...watchSignalPayload(lease.id, act.silentMinutes) },
          };
          await hubPost(fetch, hubUrl, "/v1/events", body).catch(() => {
            state.pendingHubWrites = [
              ...state.pendingHubWrites,
              { method: "POST", path: "/v1/events", body },
            ];
          });
        }
        return;
      }
      if (act?.kind === "nudge") {
        const running = state.leaseMotion[lease.id]?.running;
        const waited = (running ? COMMAND_STILL_MS : NUDGE_STILL_MS) / 60_000;
        // 止めると UE のビルドなどを途中で殺すので、コマンドの実行中は止めずに送る
        const send = (running ? deps.sendExec : undefined) ?? nudge;
        const text = running ? museRunningNudgeText(waited) : museNudgeText(waited);
        const failed = await send?.(lease, text).then(
          () => null,
          (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, STATUS_ERROR_HEAD),
        );
        // 届かなかった急かしは急かしたことにせず、次の見回りで送り直しつつ Conductor を起こす
        if (failed) {
          const dedupe = `nudge-failed:${lease.id}:${state.leaseMotion[lease.id]?.since ?? ""}`;
          if (!hasSeen(dedupe)) {
            await recordWatch(
              lease,
              "nudge_failed",
              failed,
              watchSignalPayload(lease.id, act.silentMinutes),
            );
            add({
              kind: "worker",
              ref: `${lease.id}#still`,
              action: "nudge_failed",
              category: "attention",
              text: museNudgeFailedText({
                label,
                waitedMinutes: waited,
                failed,
                panelStatus: state.leaseMotion[lease.id]?.panelStatus,
                approvalWaiting: state.execStatusCache[lease.id]?.approvalWaiting,
              }),
              dedupe,
              recheck: leaseOpen(lease.id),
            });
          }
          return;
        }
        const repeatedSince = noteNudged(lease.id, now);
        await recordWatch(
          lease,
          "nudge",
          running
            ? `${waited} 分動かず、コマンドを止めずに急かした（実行中: ${running}）`
            : `${waited} 分動かず、作業を止めずに急かした`,
          watchSignalPayload(lease.id, act.silentMinutes),
        );
        // 止めても同じ待ち方を繰り返すなら、急かしでは直らないので Conductor にやり方を指示し直させる
        if (repeatedSince) {
          await recordWatch(lease, "nudge_repeated", `${repeatedSince} にも止めた`);
          add({
            kind: "worker",
            ref: `${lease.id}#still`,
            action: "nudge_repeated",
            category: "attention",
            text: `${label}を${NUDGE_REPEAT_MS / 60_000}分のうちに2回急かしました（前回 ${repeatedSince}）。長い処理を黙って待つのを繰り返しています。スレッドを読み、処理の作りか走らせ方を指示し直す`,
            dedupe: `nudge-repeated:${lease.id}:${now.toISOString()}`,
            recheck: leaseOpen(lease.id),
          });
          return;
        }
        info(
          "mod",
          lease.id,
          "nudge",
          `${label}が${waited}分動かないため、mod が作業を止めずに急かしました`,
          leaseOpen(lease.id),
        );
        return;
      }
      if (act?.kind !== "wake") return;
      const dedupe = `still:${lease.id}:${act.since}:${act.round}`;
      if (hasSeen(dedupe)) return;
      const agendaOut = (await hubGet(fetch, hubUrl, "/v1/agenda", { status: "open" }).catch(
        () => ({ items: [] as FollowupLike[] }),
      )) as { items?: FollowupLike[] };
      if (waitingByFollowup(agendaOut.items ?? [], [lease.id, lease.task_id ?? ""], now)) return;
      const task = lease.task_id
        ? ((await hubGet(fetch, hubUrl, `/v1/tasks/${lease.task_id}`).catch(() => null)) as {
            title?: string;
            data?: { waiting_on?: string | null } | null;
          } | null)
        : null;
      // 人間の答えを待っている間は、Worker が動かなくても Conductor にできることが無い
      if (task?.data?.waiting_on === "human") return;
      const taskText = lease.task_id
        ? `${task?.title ?? "（題を取れず）"}（${lease.task_id}）`
        : "タスク無し";
      add({
        kind: "worker",
        // 状態の変化の知らせ (同じ kind・ref を置き換える) に消されないよう ref を分ける
        ref: `${lease.id}#still`,
        action: "still",
        category: "attention",
        text: stillText(
          label,
          workerState || "状態を取れず",
          act,
          content.replace(/^Muse のスレッド: /, "").slice(0, 120),
          taskText,
        ),
        dedupe,
        recheck: { check: "lease-still", refs: [lease.id], state: act.since },
      });
      await recordWatch(
        lease,
        "wake",
        `${act.minutes} 分動かず${act.nudged ? "、急かしても動かない" : ""}`,
      );
    };
    for (const lease of leasesOut.items ?? []) {
      const label = `${lease.id}（${lease.executor_id}）`;
      const kind = kindById.get(lease.executor_id);
      // 引かない休みの lease も、記録した動きで見張る
      if (skipRestingPoll(lease.id, kind)) {
        await watchStill(lease, label, kind, state.execStatusCache[lease.id]?.state ?? "", "");
        continue;
      }
      noteRestingPoll(lease.id, now);
      let failure: string | null = null;
      let status = await deps.getExecStatus(lease).catch((e: unknown) => {
        failure = (e instanceof Error ? e.message : String(e)).slice(0, STATUS_ERROR_HEAD);
        return null;
      });
      if (failure !== null) {
        const prevFailure = state.statusFailures[lease.id];
        const count = (prevFailure?.count ?? 0) + 1;
        state.statusFailures = {
          ...state.statusFailures,
          [lease.id]: { count, error: failure, woke: prevFailure?.woke },
        };
        const woke = prevFailure?.woke;
        const sameError = woke?.error === failure;
        const quiet = sameError && t - Date.parse(woke?.at ?? "") < STATUS_FAILURE_REWAKE_MS;
        if (count >= STATUS_FAILURE_LIMIT && !quiet) {
          add({
            kind: "worker",
            ref: lease.id,
            action: "status_failed",
            category: "attention",
            text: `${label}の状態を取れません：${failure}`,
            recheck: leaseOpen(lease.id),
          });
          state.statusFailures = {
            ...state.statusFailures,
            [lease.id]: { count, error: failure, woke: { at: now.toISOString(), error: failure } },
          };
        }
        continue;
      }
      if (state.statusFailures[lease.id]) {
        const rest = { ...state.statusFailures };
        delete rest[lease.id];
        state.statusFailures = rest;
      }
      if (!status) continue;
      const epoch = state.leaseEpoch[lease.id] ?? 0;
      const cachedBefore = state.execStatusCache[lease.id];
      const staleObservation =
        (status.observed_epoch !== undefined && status.observed_epoch < epoch) ||
        (status.state === "finished" &&
          cachedBefore?.state === "working" &&
          cachedBefore.epoch === epoch &&
          reportKeyOf(status.report) !== undefined &&
          reportKeyOf(status.report) === cachedBefore.reportKey);
      if (staleObservation) {
        await watchStill(lease, label, kind, cachedBefore?.state ?? "working", "");
        continue;
      }
      if ((status.note ?? "").includes("状態を読めませんでした")) continue;
      observeMotion(lease.id, status, now);
      // 自動で押してよい表に合う承認 (いまは SSH 経由で github・ポート 22 の1行) は、
      // Conductor を起こさずに見張りが「このサイトで常に許可」を押す。
      // 表に無い求めは「一度だけ許可」も押さず、いまどおり起こしに出す。
      // 押せなかったときもいまどおり起こしに出し、同じ求めは押し直さない
      // (控えの approvalRequest で見分ける)
      const approvalKey = status.approval_waiting
        ? `${status.permission_chat_title ?? ""}\n${status.permission_request ?? ""}`
        : undefined;
      const autoApproval =
        status.state === "needs_input" && status.approval_waiting
          ? autoPermissionApproval(status.permission_request)
          : null;
      // 押した求めが走査の控えからもう一度返っても、押し直さず起こしにも出さない
      if (autoApproval && state.execStatusCache[lease.id]?.autoApprovedRequest === approvalKey) {
        continue;
      }
      if (
        autoApproval &&
        deps.approveAutoExec &&
        state.execStatusCache[lease.id]?.approvalRequest !== approvalKey
      ) {
        const pressed = await deps.approveAutoExec(lease, autoApproval).catch(() => null);
        if (pressed) {
          state.execStatusCache = {
            ...state.execStatusCache,
            [lease.id]: {
              ...state.execStatusCache[lease.id],
              autoApprovedRequest: approvalKey,
            },
          };
          const chatTitle = pressed.chat_title ?? status.permission_chat_title ?? null;
          await recordWatch(
            lease,
            "permission_auto_approved",
            `${chatTitle ? `サイドチャット「${chatTitle}」` : "この lease のサブチャット"}で承認「${autoApproval.request}」を「${autoApproval.button}」で自動で許可しました`,
            {
              rule: autoApproval.id,
              button: autoApproval.button,
              permission_request: status.permission_request ?? autoApproval.request,
              permission_chat_title: chatTitle,
            },
          );
          continue;
        }
      }
      // 途中で公開した Artifact は、状態が変わらなくてもタスクの成果物へ載せる
      await reportPublishedArtifacts(caps, hubUrl, lease, status.published_artifacts);
      // 完了の関門: 済んだ報告に成果物の URL が無ければ完了として受けず、URL を求めて needs_input にする
      if (status.state === "finished" && status.report?.status === "done") {
        const urls = deliverableUrls(status.report);
        if (
          urls.length === 0 &&
          CONDUCTOR_PUBLISH_WORK_KINDS.includes(lease.external_ref?.work_kind ?? "")
        ) {
          // 済んだ報告のまま記録し、Conductor が Artifact を付けた時点で Hub が完了にする
          // Worker の状態の行は同じ ref の控えを置き換えるので、タスクの ref で出す
          add({
            kind: "task",
            ref: lease.task_id ?? lease.id,
            action: "publish_report",
            category: "attention",
            text: `${label}：${CONDUCTOR_PUBLISH_MESSAGE}`,
            dedupe: `worker:${lease.id}:publish:${reportKeyOf(status.report)}`,
            recheck: leaseOpen(lease.id),
          });
        } else if (urls.length === 0) {
          const retries = state.deliverableRetries[lease.id] ?? 0;
          if (deps.sendExec && retries < REPORT_RETRY_LIMIT) {
            state.deliverableRetries = {
              ...state.deliverableRetries,
              [lease.id]: retries + 1,
            };
            // 続きを送ると実行先の控えが上書きされ報告が消えるので、送る前に中身を Hub に残す
            const summary = status.report.summary ?? "";
            await recordWatch(
              lease,
              "ask_deliverable",
              (summary.split("\n")[0] ?? "").slice(0, 120),
              {
                report_summary: summary.slice(0, REPORT_SUMMARY_MAX),
              },
            );
            await deps.sendExec(lease, NO_DELIVERABLE_MESSAGE).catch(() => undefined);
          }
          status = {
            ...status,
            state: "needs_input",
            questions: [NO_DELIVERABLE_MESSAGE],
            deliverable_waiting: true,
          };
        } else {
          if (state.deliverableRetries[lease.id]) {
            const rest = { ...state.deliverableRetries };
            delete rest[lease.id];
            state.deliverableRetries = rest;
          }
          await reportDeliverables(caps, hubUrl, lease, status.report);
        }
      }
      // Muse 側の応答エラーは、Conductor を起こさず mod が自分で続きを頼む。
      // 同じエラーが MUSE_ERROR_WAKE_COUNT 回続いたときだけ Conductor を起こす
      const isMuseError =
        status.state === "needs_input" &&
        (status.questions ?? []).some((q) => q.includes(MUSE_ERROR_MESSAGE));
      if (!isMuseError && state.museErrorRetries[lease.id]) {
        const retries = { ...state.museErrorRetries };
        delete retries[lease.id];
        state.museErrorRetries = retries;
        forgetSeen(`worker:${lease.id}:museerror`);
      }
      if (isMuseError && deps.sendExec) {
        const count = (state.museErrorRetries[lease.id] ?? 0) + 1;
        state.museErrorRetries = { ...state.museErrorRetries, [lease.id]: count };
        if (count < MUSE_ERROR_WAKE_COUNT) {
          await deps.sendExec(lease, MUSE_ERROR_RETRY_TEXT).catch(() => undefined);
          info(
            "mod",
            lease.id,
            "muse_retry",
            `Worker ${lease.id} の応答がエラーで途切れたため、mod が続きを頼みました (${count}/${MUSE_ERROR_WAKE_COUNT})`,
            leaseOpen(lease.id),
          );
          continue;
        }
        add({
          kind: "worker",
          ref: lease.id,
          action: "muse_error",
          category: "attention",
          text: `${label}の Muse 側の応答エラーが ${count} 回続いています：${(status.questions ?? []).join(" / ")}`,
          dedupe: `worker:${lease.id}:museerror`,
          recheck: leaseOpen(lease.id),
        });
        continue;
      }
      // FIX-11: 報告が無い needs_input は、まず Worker へ報告のやり直しを求める (最大2回)
      const noReportQ =
        status.state === "needs_input"
          ? (status.questions ?? []).find((q) => q.includes(NO_REPORT_MESSAGE))
          : undefined;
      const noReport = noReportQ !== undefined;
      if (status.state !== "needs_input" && state.reportRetries[lease.id]) {
        const retries = { ...state.reportRetries };
        delete retries[lease.id];
        state.reportRetries = retries;
        forgetSeen(`worker:${lease.id}:noreport`);
      }
      if (noReport && deps.sendExec) {
        const retries = state.reportRetries[lease.id] ?? 0;
        if (retries < REPORT_RETRY_LIMIT) {
          state.reportRetries = { ...state.reportRetries, [lease.id]: retries + 1 };
          await deps.sendExec(lease, reportRetryText(noReportQ)).catch(() => undefined);
          info(
            "mod",
            lease.id,
            "report_retry",
            `Worker ${lease.id} へ報告のやり直しを求めました (${retries + 1}/${REPORT_RETRY_LIMIT})`,
            leaseOpen(lease.id),
          );
          continue;
        }
        add({
          kind: "worker",
          ref: lease.id,
          action: "no_report",
          category: "attention",
          text: `${label}が報告のないまま、やり直しの上限 (${REPORT_RETRY_LIMIT}回) に達しました`,
          dedupe: `worker:${lease.id}:noreport`,
          recheck: leaseOpen(lease.id),
        });
        continue;
      }
      const cached = state.execStatusCache[lease.id];
      const freshReportKey = reportKeyOf(status.report);
      const reportChanged =
        status.state === "finished" &&
        freshReportKey !== undefined &&
        cached?.reportKey !== undefined &&
        freshReportKey !== cached.reportKey;
      // 見回りの間に終わった短いターンは working を見ないので、新しい報告が出た時を最後の動きにする
      const activityStatus =
        reportChanged && !status.last_activity_at
          ? { ...status, last_activity_at: now.toISOString() }
          : status;

      // いまの作業の1行と最後の動きを、変わったときだけ Hub へ送る (Console が出す)
      await reportLeaseActivity(
        caps,
        hubUrl,
        lease.id,
        activityStatus,
        now,
        state.leaseMotion[lease.id]?.since,
      );
      const prev = state.execStatusCache[lease.id];
      const lastActivityAt = status.last_activity_at ?? prev?.lastActivityAt;
      const reportKey = reportKeyOf(status.report);
      // 見回りの間 (2分) に終わる短い作業は working を見ないまま finished に戻るので、新しい報告で動いたと知る
      const reportedAgain =
        prev?.state === "finished" &&
        status.state === "finished" &&
        reportKey !== undefined &&
        reportKey !== prev.reportKey;
      // 承認の求めが出た・替わったときは、状態が同じ needs_input でも変化として扱う
      // (自動承認に失敗した求めを起こしに出すため)
      const approvalChanged =
        (prev?.approvalWaiting ?? false) !== (status.approval_waiting ?? false) ||
        prev?.approvalRequest !== approvalKey;
      if (prev?.state === status.state && !reportedAgain && !approvalChanged) {
        state.execStatusCache = {
          ...state.execStatusCache,
          [lease.id]: {
            ...prev,
            lastActivityAt,
            reportKey: reportKey ?? prev.reportKey,
            observedAt: now.getTime(),
            epoch: state.leaseEpoch[lease.id] ?? 0,
            deliverableWaiting: status.deliverable_waiting ?? prev.deliverableWaiting,
            approvalWaiting: status.approval_waiting ?? prev.approvalWaiting,
            approvalRequest: approvalKey,
            autoApprovedRequest:
              approvalKey && prev.autoApprovedRequest === approvalKey
                ? prev.autoApprovedRequest
                : undefined,
          },
        };
        if (state.execStatusPending[lease.id]) {
          const restPending = { ...state.execStatusPending };
          delete restPending[lease.id];
          state.execStatusPending = restPending;
        }
        await watchStill(lease, label, kind, status.state, threadContent(status.note));
        continue;
      }
      // FIX-62: needs_input と failed への変化は、2回続けて同じ状態を見てから記録・通知する。
      // ステップの合間にパネルが一瞬 idle に見えるだけの揺れを、経過と起こしに残さない
      if (
        (status.state === "needs_input" && !status.approval_waiting) ||
        status.state === "failed"
      ) {
        const pending = state.execStatusPending[lease.id];
        const count = pending?.state === status.state ? pending.count + 1 : 1;
        if (count < STATUS_CONFIRM_COUNT) {
          state.execStatusPending = {
            ...state.execStatusPending,
            [lease.id]: { state: status.state, count },
          };
          // 記録はしないが、最後の動きの時刻だけは保つ
          if (prev) {
            state.execStatusCache = {
              ...state.execStatusCache,
              [lease.id]: { ...prev, lastActivityAt },
            };
          }
          await watchStill(lease, label, kind, status.state, threadContent(status.note));
          continue;
        }
      }
      // 記録が決まったら保留は消す
      if (state.execStatusPending[lease.id]) {
        const restPending = { ...state.execStatusPending };
        delete restPending[lease.id];
        state.execStatusPending = restPending;
      }
      await watchStill(lease, label, kind, status.state, threadContent(status.note));
      const changes = (prev?.changes ?? 0) + 1;
      // はじめて見る lease は取得した時からこの状態とみなす (起動し直した後の lease は起こしの側で記録済み)
      const since = prev
        ? now.toISOString()
        : (restartedSince(status) ?? lease.acquired_at ?? now.toISOString());
      state.execStatusCache = {
        ...state.execStatusCache,
        [lease.id]: {
          state: status.state,
          changes,
          since,
          lastActivityAt,
          activityText: prev?.activityText,
          reportKey,
          observedAt: now.getTime(),
          epoch: state.leaseEpoch[lease.id] ?? 0,
          deliverableWaiting: status.deliverable_waiting ?? false,
          approvalWaiting: status.approval_waiting ?? false,
          approvalRequest: approvalKey,
          autoApprovedRequest:
            approvalKey && prev?.autoApprovedRequest === approvalKey
              ? prev.autoApprovedRequest
              : undefined,
        },
      };
      if (reportedAgain) {
        // Hub の状態機械が、見逃した作業の始まりと新しい報告をたどれるようにする
        await hubPost(fetch, hubUrl, "/v1/events", {
          type: "worker.status",
          lease_id: lease.id,
          task_id: lease.task_id,
          payload: { state: "working", source: "mod" },
        }).catch(() => undefined);
        forgetSeen(`wstate:${lease.id}:`);
      }
      await hubPost(fetch, hubUrl, "/v1/events", {
        type: "worker.status",
        lease_id: lease.id,
        task_id: lease.task_id,
        payload: {
          state: status.state,
          source: "mod",
          ...reportPayload(status.state, status.report),
        },
      }).catch(() => undefined);
      appendLines.push(`Worker の状態が変わりました: ${lease.id} → ${status.state}`);
      // 受け取りの関門: 済みの報告で起こすとき、そのタスクの人間の言った症状を原文で並べる
      const symptoms =
        status.state === "finished" && status.report?.status === "done" && lease.task_id
          ? await symptomsDetail(fetch, hubUrl, lease.task_id)
          : "";
      enqueueWorkerState(
        lease.id,
        label,
        status.state,
        workerStateDetail(status, lease.executor_id) + symptoms,
        t,
        {
          reportKey: status.state === "finished" ? reportKey : undefined,
          ...(status.approval_waiting
            ? { action: "approval_waiting" }
            : status.deliverable_waiting
              ? { action: "deliverable_waiting" }
              : {}),
        },
      );
    }
  }

  // CN-08: 待ち受けが取りこぼした未読の発言も、同じ関数で控えに入れる
  const consoleOut = (await hubGet(fetch, hubUrl, "/v1/console/messages", {
    pending: "1",
  }).catch(() => ({ items: [] as ConsoleWaitMessage[] }))) as { items?: ConsoleWaitMessage[] };
  const pickedMsgs = consoleOut.items ?? [];
  const picked = new Set(await pickConsoleMessages(caps, hubUrl, pickedMsgs, t));
  for (const msg of pickedMsgs) {
    if (picked.has(msg.id)) {
      const head = consoleMessageHead(msg.action, msg.ref);
      appendLines.push(
        head ? `Console で人間が発言しました: ${head}` : "Console で人間が発言しました",
      );
    }
  }

  // conductor-memory 4節: 未処理の依頼の照合。instruction の発言で agenda もタスクも無いものを数え、
  // followup を自動で作り直し、open な followup を起こす。
  // 照合の対象は照合を入れた時刻より後 かつ 直近24時間の発言だけ (findUnprocessedInstructions 側で絞る)。
  // 起こしは1件1行: 発言の本文の先頭80字と agenda の ID を並べ、発言と agenda で二重に出さない。
  {
    // 照合の窓より前の発言と、それを ref に持たない done の agenda は照合に効かないので引かない (D1 の読み取り行数)
    const instrOut = (await hubGet(fetch, hubUrl, "/v1/utterances", {
      classification: "instruction",
      since: new Date(reconciliationCutoff({ now })).toISOString(),
    }).catch(() => ({ items: [] as { id: string; text?: string; created_at?: string }[] }))) as {
      items?: { id: string; text?: string; created_at?: string }[];
    };
    type AgendaItem = {
      kind: string;
      ref: string | null;
      status: string;
      id: string;
      content: string;
      due_at?: string | null;
      stale_refs?: AgendaStaleRef[];
    };
    const agendaGet = (query: Record<string, string>) =>
      (
        hubGet(fetch, hubUrl, "/v1/agenda", query).catch(() => ({ items: [] })) as Promise<{
          items?: AgendaItem[];
        }>
      ).then((out) => out.items ?? []);
    const instrIds = (instrOut.items ?? []).map((u) => u.id);
    const [agendaOpen, agendaReferred] = await Promise.all([
      agendaGet({ status: "open" }),
      instrIds.length > 0 ? agendaGet({ refs: instrIds.join(",") }) : Promise.resolve([]),
    ]);
    const agendaById = new Map<string, AgendaItem>();
    for (const a of [...agendaOpen, ...agendaReferred]) agendaById.set(a.id, a);
    const agendaAll = { items: [...agendaById.values()] };
    const tasksOut = (await hubGet(fetch, hubUrl, "/v1/tasks", {}).catch(() => ({
      items: [] as { data?: Record<string, unknown> }[],
    }))) as { items?: { data?: Record<string, unknown> }[] };
    const taskUttIds = (tasksOut.items ?? [])
      .map((task) => task.data?.utterance_id)
      .filter((v): v is string => typeof v === "string");
    const instructions = instrOut.items ?? [];
    const textById = new Map(instructions.map((u) => [u.id, u.text ?? ""]));
    const missing = findUnprocessedInstructions(instructions, agendaAll.items ?? [], taskUttIds, {
      now,
    });
    const requests: UnprocessedRequest[] = [];
    // 先に open な followup を集める (agenda の ID と、ref 経由で発言の本文が分かる)
    for (const a of agendaAll.items ?? []) {
      if (a.kind !== "followup" || a.status !== "open" || !followupIsDue(a, now)) continue;
      if (isOrganizerAgenda(a)) continue;
      requests.push({
        utteranceId: a.ref,
        agendaId: a.id,
        text: (a.ref ? textById.get(a.ref) : undefined) || a.content,
        staleRefs: a.stale_refs,
      });
    }
    for (const u of missing) {
      const created = (await hubPost(fetch, hubUrl, "/v1/agenda", {
        kind: "followup",
        content: followupContent(u.text ?? ""),
        ref: u.id,
      }).catch(() => null)) as { id?: string } | null;
      requests.push({
        utteranceId: u.id,
        agendaId: typeof created?.id === "string" ? created.id : null,
        text: u.text ?? "",
      });
    }
    const lines = unprocessedRequestLines(requests);
    // lines は requests を重複除きした順と対応する。dedupe は発言単位で1つにする
    const seenKeys = new Set<string>();
    let lineIndex = 0;
    for (const r of requests) {
      const key = r.utteranceId ?? (r.agendaId ? `agenda:${r.agendaId}` : `text:${r.text}`);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const line = lines[lineIndex++];
      if (!line) continue;
      add({
        kind: "instruction",
        ref: r.agendaId ?? r.utteranceId ?? key,
        action: "open",
        category: "attention",
        text: `未処理の依頼：${line}`,
        dedupe: `instruction:${key}`,
        ...(r.agendaId ? { recheck: { check: "agenda-open", refs: [r.agendaId] } } : {}),
      });
    }
  }

  // 人間の訂正・苦情 (rule_candidate)。どう扱うかは CLAUDE.md の判断指針にある
  const rules = (await hubGet(fetch, hubUrl, "/v1/agenda", { status: "open" }).catch(() => ({
    items: [] as { id: string; kind: string; content: string; created_at?: string }[],
  }))) as { items?: { id: string; kind: string; content: string; created_at?: string }[] };
  for (const a of rules.items ?? []) {
    if (a.kind !== "rule_candidate") continue;
    const ruleAt = Date.parse(a.created_at ?? "");
    noteConversation({ ruleAt: Number.isFinite(ruleAt) ? ruleAt : t });
    add({
      kind: "rule",
      ref: a.id,
      action: "open",
      category: "attention",
      text: `人間の訂正・苦情 ${a.id}：${a.content}`,
      dedupe: `rule:${a.id}`,
      // 控えに積んだ後に閉じた訂正 (起動し直しをまたいだものを含む) は届けない
      recheck: { check: "agenda-open", refs: [a.id] },
    });
  }

  // WK-04 (agenda の期限・pool の停止明け) と WK-06 (新しい質問の通知) は summary で見る
  const summary = (await hubGet(fetch, hubUrl, "/v1/summary").catch(
    () => null,
  )) as SummaryShape | null;
  if (summary) {
    state.summaryCache = summary as Record<string, unknown>;
    caps.uiStatus(statusLineText(summary));
    for (const due of summary.agenda?.due ?? []) {
      const note = staleAgendaNote(due.stale_refs);
      add({
        kind: "agenda",
        ref: due.id,
        action: "due",
        category: "attention",
        text: `agenda の期限が来ました: ${due.content}${note ? `\n${note}` : ""}`,
        dedupe: `agenda:${due.id}`,
        recheck: { check: "agenda-open", refs: [due.id] },
      });
    }
    for (const pool of summary.pools ?? []) {
      if (pool.paused_until && pool.paused_until <= now.toISOString()) {
        // 止まった Worker は status の変化で起こすので、停止明けそのものはお知らせ
        add({
          kind: "pool",
          ref: pool.id,
          action: "resumed",
          category: "info",
          text: `pool ${pool.id} の停止が明けました`,
          dedupe: `pool:${pool.id}:${pool.paused_until}`,
        });
      }
    }
    const openQuestions = summary.agenda?.open_questions ?? 0;
    if (openQuestions > state.questionNotified) {
      // WK-06: 実物に $.ui.notify はないため toast で知らせる
      caps.uiToast("人間への新しい質問があります");
      result.notified = true;
    }
    state.questionNotified = openQuestions;
  }

  // 取り消されたタスクの lease が開いたままなら閉じる (取り消しの入口を問わない)
  for (const c of await closeCancelledTaskLeases(caps, hubUrl, t).catch(() => [])) {
    info(
      "mod",
      c.leaseId,
      c.ok ? "cancelled_lease_closed" : "cancelled_lease_close_failed",
      c.ok
        ? `取り消されたタスク ${c.taskId} の lease ${c.leaseId} を閉じました${c.note ? `（${c.note}）` : ""}`
        : `取り消されたタスク ${c.taskId} の lease ${c.leaseId} を閉じられませんでした: ${c.note}`,
    );
  }

  // 閉じた lease の Worker の常駐が残っていれば片付ける (30分おき)
  const sweep = await sweepStaleHosts(caps, hubUrl, t).catch(() => null);
  for (const s of sweep?.swept ?? []) {
    info(
      "mod",
      s.host,
      "sweep",
      `${s.host} に残っていた Worker の常駐を片付けました：${s.removed.join("、")}`,
    );
  }
  for (const label of sweep?.staleSessions.sessions ?? []) {
    info(
      "mod",
      label,
      "session_swept",
      `lease に結びつかない古いセッションをアーカイブしました：${label}`,
    );
  }
  for (const label of sweep?.staleSessions.museThreads ?? []) {
    info(
      "mod",
      label,
      "muse_thread_swept",
      `閉じた lease の Muse のサブチャットをアーカイブしました：${label}`,
    );
  }
  for (const host of sweep?.ghRepaired ?? []) {
    info(
      "mod",
      host,
      "gh_repaired",
      `${host} の GitHub の認証が切れていたので、ほかの Mac のトークンで入れ直しました`,
    );
  }
  for (const host of sweep?.ghBroken ?? []) {
    add({
      kind: "gh",
      ref: host,
      action: "auth_broken",
      category: "attention",
      text: `${host} の GitHub の認証が切れていて、自動では入れ直せませんでした。認証の生きている Mac がありません（gh auth status）`,
      dedupe: `gh-auth:${host}:${now.toISOString().slice(0, 10)}`,
    });
  }

  // GitHub の API の上限に当たっていれば、認証切れではないと戻る時刻を添えて1件だけお知らせする。
  // 報告の確かめ (verify.ts) が控えた上限も同じお知らせにまとめる
  const rateUntil = Math.max(sweep?.ghRateLimitedUntil ?? 0, state.ghRateLimitUntil ?? 0);
  if (rateUntil > t && rateUntil !== state.ghRateLimitNotifiedUntil) {
    state.ghRateLimitNotifiedUntil = rateUntil;
    add({
      kind: "gh",
      ref: "rate_limit",
      action: "rate_limited",
      category: "info",
      text: `GitHub の API の上限（1時間5000回）に当たっています。認証切れではありません。${new Date(rateUntil).toISOString()} に戻るまで報告の確かめを延ばし、戻ってから確かめ直します`,
      dedupe: `gh-rate-limit:${rateUntil}`,
    });
  }

  // 実行先に10分おきの ssh が3回続けて届かなければ、届かない間は1回だけ起こす。戻ればお知らせする
  const alive = await checkHostsAlive(caps, hubUrl, t).catch(() => null);
  for (const d of alive?.down ?? []) {
    const last = d.lastOkAt ? new Date(d.lastOkAt).toISOString() : "不明";
    add({
      kind: "executor",
      ref: d.host,
      action: "unreachable",
      category: "attention",
      text: `実行先 ${d.host} に30分届きません（最後に届いた時刻：${last}）${waitingPrs()}。電源・ログオン・Windows Update の再起動を疑い、人間に確かめてもらう`,
      dedupe: `host-down:${d.host}:${d.lastOkAt ?? 0}`,
    });
  }
  for (const host of alive?.recovered ?? []) {
    add({
      kind: "executor",
      ref: host,
      action: "reachable",
      category: "info",
      text: `実行先 ${host} に届くようになりました（戻りました）`,
      dedupe: `host-up:${host}:${t}`,
    });
  }

  // 重い作業の1つのプロセスがメモリを食い過ぎていれば、プロジェクトと量を添えてお知らせする
  for (const b of await scanMemoryAlerts(caps, hubUrl, t).catch(() => [])) {
    add({
      kind: b.workload.id,
      ref: `${b.host}:${b.pid}`,
      action: "memory",
      category: "info",
      text: memoryAlertText(b),
      dedupe: `${b.workload.id}-mem:${b.host}:${b.pid}`,
      recheck: { check: "process", refs: [`${b.host}:${b.pid}`] },
    });
  }

  // 使用量は全 source を一括で測る。上限に達した・明けたは要対応、それ以外の水準の変化はお知らせ
  const usageResult = await usageTicks(caps, hubUrl, now).catch(() => null);
  for (const wake of usageResult?.wakes ?? []) {
    add({
      kind: "usage",
      ref: wake.poolId,
      action: wake.level,
      category: wake.attention ? "attention" : "info",
      text: wake.reason,
      dedupe: wake.key,
      replaceRef: true,
    });
  }

  // CX-03: 差分だけを1行ずつ追加する。同じ内容を2回追加しない (cursor とポーリングの比較で担保)
  for (const line of appendLines) {
    caps.uiLog(line);
    result.appended += 1;
  }

  // 記憶の整理役は Conductor の会話の外で走らせる。起こしには何も出さない
  await organizerTick(caps, hubUrl, t).catch(() => undefined);

  await persistWakeQueue(caps);
  const flushed = await flushWake(caps, hubUrl, { now: t }).catch(() => null);
  result.woke = flushed?.sent ?? false;
  armFlush(caps, hubUrl, t);
  return result;
}

/** 続きを進めるための知らせ: 見出し・作業コピー・動いている lease・期限の来た agenda・記憶の索引・未処理の依頼・直近の成果物。
 * after-restart.md は廃止した (conductor-memory 3.2)。起動し直しの前に残すことは agenda と journal でまかなう */
export async function resumeLines(
  caps: Caps,
  hubUrl: string,
  header: string,
  options: { afterRestart?: boolean } = {},
): Promise<{
  lines: string[];
  leases: ActiveLease[];
  afterRestart: { path: string; text: string } | null;
}> {
  void options;
  const fetch = caps.fetch;
  const leasesOut = (await hubGet(fetch, hubUrl, "/v1/leases", { status: "active" }).catch(() => ({
    items: [] as ActiveLease[],
  }))) as { items?: ActiveLease[] };
  const summary = (await hubGet(fetch, hubUrl, "/v1/summary").catch(
    () => null,
  )) as SummaryShape | null;
  const leases = leasesOut.items ?? [];
  const due = summary?.agenda?.due ?? [];
  const nameById = new Map<string, string>();
  if (leases.length > 0) {
    const execOut = (await hubGet(fetch, hubUrl, "/v1/executors").catch(() => ({
      items: [] as { id: string; name?: string }[],
    }))) as { items?: { id: string; name?: string }[] };
    for (const e of execOut.items ?? []) if (e.name) nameById.set(e.id, e.name);
  }
  const lines = [header];
  const unreadable = await unreadableRoot(caps);
  if (unreadable) {
    lines.push(
      `  - 作業コピー ${unreadable} を読めません（claude の本体が入れ替わって macOS の書類フォルダの許可が外れた恐れ）`,
    );
  }
  for (const lease of leases) {
    let title = "";
    if (lease.task_id) {
      const task = (await hubGet(fetch, hubUrl, `/v1/tasks/${lease.task_id}`).catch(
        () => null,
      )) as { title?: string } | null;
      title = task?.title ?? "";
    }
    const name = nameById.get(lease.executor_id) ?? lease.executor_id;
    const executor = lease.host_id ? `${name}・${lease.host_id}` : name;
    lines.push(`  - lease ${lease.id}（${executor}）${title ? `: ${title}` : ""}`);
  }
  for (const d of due) {
    const note = staleAgendaNote(d.stale_refs);
    lines.push(`  - agenda: ${d.content}${note ? `\n    ${note}` : ""}`);
  }
  const memOut = (await hubGet(fetch, hubUrl, "/v1/memories", { status: "active" }).catch(() => ({
    items: [] as { id: string; kind: string; scope: string; content: string }[],
  }))) as { items?: { id: string; kind: string; scope: string; content: string }[] };
  const memLines = memoryIndexLines(memOut.items ?? []);
  if (memLines.length) lines.push("  記憶の索引（本文は qt_memory_search で引く）：", ...memLines);
  // 未処理の依頼: 1件1行で、本文の先頭80字と agenda の ID を並べ、同じ依頼は二重に出さない
  type AgendaItem = {
    id: string;
    kind: string;
    content: string;
    ref: string | null;
    due_at?: string | null;
    stale_refs?: AgendaStaleRef[];
  };
  const agendaOut = (await hubGet(fetch, hubUrl, "/v1/agenda", { status: "open" }).catch(() => ({
    items: [] as AgendaItem[],
  }))) as { items?: AgendaItem[] };
  const followups = (agendaOut.items ?? []).filter(
    (a) => a.kind === "followup" && followupIsDue(a, Date.now()) && !isOrganizerAgenda(a),
  );
  const requestLines = unprocessedRequestLines(
    followups.map((a) => ({
      utteranceId: a.ref,
      agendaId: a.id,
      text: a.content,
      staleRefs: a.stale_refs,
    })),
  );
  if (requestLines.length) {
    lines.push(`  未処理の依頼 (${requestLines.length}件)：`);
    for (const line of requestLines) lines.push(`  - ${line}`);
  }
  // 直近の成果物 (最大10件)
  const artOut = (await hubGet(fetch, hubUrl, "/v1/artifacts", { limit: "10" }).catch(() => ({
    items: [] as { kind: string; ref: string }[],
  }))) as { items?: { kind: string; ref: string }[] };
  if ((artOut.items ?? []).length) {
    lines.push("  直近の成果物：");
    for (const a of artOut.items ?? []) lines.push(`  - [${a.kind}] ${a.ref}`);
  }
  return { lines, leases, afterRestart: null };
}

/** WK-09: 起動し直したら必ず1回起こす (起こさないと、起動し直す前に約束した確かめ等が誰にも拾われない) */
export async function wakeOnSessionStart(
  caps: Caps,
  hubUrl: string,
  deps: WakeDeps = {},
): Promise<boolean> {
  const restartText = async (): Promise<string> => {
    const { lines } = await resumeLines(caps, hubUrl, "起動し直しました。続きを進めてください");
    // 控えの Windows の台が Conductor の台から引き継いで起きたときに、どこで起きたかを伝える
    const self = caps.selfHost ? await caps.selfHost().catch(() => null) : null;
    const host = self?.relayHost ?? self?.hostname;
    if (host) lines.splice(1, 0, `  この Conductor は ${host} で動いています`);
    return lines.join("\n");
  };
  registerRestartRefresher(async () => restartText());
  // FIX-68: 起動直後は見回りがまだ回っていないので、ブリーフの前に Worker の状態をその場で取る。
  // 一覧の文は status を引き終えてから作る (引いている間に閉じた lease を載せない)
  if (deps.getExecStatus) {
    const leasesOut = (await hubGet(caps.fetch, hubUrl, "/v1/leases", {
      status: "active",
    }).catch(() => ({ items: [] as ActiveLease[] }))) as { items?: ActiveLease[] };
    for (const lease of leasesOut.items ?? []) {
      const status = await deps.getExecStatus(lease).catch(() => null);
      if (status) {
        const prev = state.execStatusCache[lease.id];
        state.execStatusCache = {
          ...state.execStatusCache,
          [lease.id]: {
            ...prev,
            state: status.state,
            since: prev?.since ?? restartedSince(status),
            lastActivityAt: status.last_activity_at ?? prev?.lastActivityAt,
            reportKey: reportKeyOf(status.report) ?? prev?.reportKey,
            observedAt: Date.now(),
            epoch: state.leaseEpoch[lease.id] ?? 0,
          },
        };
        if (WAKE_ATTENTION_STATES.includes(status.state)) {
          enqueueWorkerState(
            lease.id,
            `${lease.id}（${lease.executor_id}）`,
            status.state,
            workerStateDetail(status, lease.executor_id),
            Date.now(),
            {
              reportKey: status.state === "finished" ? reportKeyOf(status.report) : undefined,
            },
          );
        } else {
          dropQueuedWorkerState(lease.id);
        }
        await reportLeaseActivity(caps, hubUrl, lease.id, status, new Date());
        await reportPublishedArtifacts(caps, hubUrl, lease, status.published_artifacts);
        if (status.state === "finished" && status.report?.status === "done") {
          await reportDeliverables(caps, hubUrl, lease, status.report);
        }
      }
    }
  }
  const now = Date.now();
  enqueue(
    {
      kind: "restart",
      ref: "session",
      action: "start",
      category: "attention",
      text: await restartText(),
      refresh: "restart",
    },
    now,
  );
  state.wakeQueue.fullBriefNext = true;
  await flushWake(caps, hubUrl, { now, trigger: "restart" });
  return true;
}

/** 作業コピーの root が読めなければその root を返す */
async function unreadableRoot(caps: Caps): Promise<string | null> {
  const root = caps.sessionRoot?.() ?? null;
  if (!root) return null;
  try {
    await caps.fsRead(`${root}/package.json`);
    return null;
  } catch {
    return root;
  }
}

/** 前の回が終わるまで次の回を始めない（重ねると qt-muse の status が積み上がり、Conductor の呼び出しが後ろで時間切れになる） */
export function skipWhileRunning(run: () => Promise<unknown>): () => void {
  let running = false;
  return () => {
    if (running) return;
    running = true;
    void run()
      .catch(() => undefined)
      .finally(() => {
        running = false;
      });
  };
}

/** WK-01: 起床ループを始める */
export function startWakeLoop(caps: Caps, hubUrl: string, deps: WakeDeps = {}): void {
  void initEventCursor(caps, hubUrl).catch(() => undefined);
  caps.clockEvery(
    WAKE_INTERVAL_MS,
    skipWhileRunning(() => wakeTick(caps, hubUrl, deps)),
  );
}
