import { activityLine } from "@quartetto/core/pure/console";
import { withBrief } from "./brief.js";
// 起床ループ (7.7) と PR 追跡の機械部分 (10節 PR-05)。
// session.start で clock.every を120秒間隔で始める (WK-01)。
// 差分の追加は実物の $.ui.log (末尾への1行追加) で行う。$.session.append は実物にはない。
import type { Caps } from "./caps.js";
import { updateConductorState } from "./console-sync.js";
import {
  type ConsoleWaitMessage,
  confirmAndRedeliver,
  deliverConsoleMessage,
} from "./console-wait.js";
import { MUSE_ERROR_MESSAGE } from "./executors/muse.js";
import { NO_REPORT_MESSAGE } from "./executors/verify.js";
import { sweepStaleHosts } from "./host-sweep.js";
import { hubGet, hubPatch, hubPost } from "./hub-client.js";
import { maybeSetupSsh } from "./ssh-setup.js";
import { state } from "./state.js";
import { type SummaryShape, statusLineText } from "./ui.js";
import { usageTicks } from "./usage.js";

export const WAKE_INTERVAL_MS = 120_000;
export const WAKE_MIN_INTERVAL_MS = 5 * 60_000;
export const WAKE_ATTENTION_STATES = ["needs_input", "usage_limited", "finished", "failed"];
export const PR_ATTENTION_STATES = ["ci_failing", "changes_requested", "approved"];
/** WK-10: muse の working の中身がこの時間変わらなければ停滞とみなす */
export const MUSE_STALL_MS = 15 * 60_000;

/**
 * WK-10 改: 停滞の検知で比べる中身は、そのスレッド自身の中身だけにする。
 * アダプターはスレッドの最後の発言を "Muse のスレッド: …" の note で渡す。
 * パネル由来の note ("Muse のパネル: …"、旧い qt-muse / アダプターが返す) は
 * 他のスレッドの項目の文が混ざるため、中身として数えず空 (不変) に倒す:
 * 他のスレッドの動きで数え直しにならず、起こす文にも他のスレッドの文を混ぜない。
 */
export function museStallContent(note: string | undefined): string {
  if (!note) return "";
  if (note.startsWith("Muse のスレッド:")) return note;
  return "";
}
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

/** 1回の通知に並べる訂正・苦情の数 (残りは数だけ伝える) */
export const RULE_CANDIDATES_PER_WAKE = 10;
/** 停滞した Muse を mod が自分で急かすまでの時間と、急かしても動かないとき Conductor を起こすまでの時間 */
export const MUSE_NUDGE_MS = 10 * 60_000;
export const MUSE_AFTER_NUDGE_MS = 10 * 60_000;
/** Muse は裏で走らせたコマンドの結果が自動で届くのを待ち続けて止まることがある */
/** Muse 側の応答エラーが続いた回数の上限。これに達したら Conductor を起こす */
export const MUSE_ERROR_WAKE_COUNT = 3;
/** Muse 側の応答エラーを見たとき、mod が Conductor を起こさずに自分で送る続きの催促 */
export const MUSE_ERROR_RETRY_TEXT = "前の応答がエラーで途切れました。続きから進めてください";
export const MUSE_NUDGE_TEXT =
  "Conductor の見回りです。10分ほど動きが見えません。裏で走らせたコマンドの結果が自動で届くのを待たず、いまその出力と終了状態を直接見て、次の手順へ進んでください。止まる必要があるなら、何を待っているかを1行で返してください。";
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
}

export interface WakeDeps {
  /** WK-03: アダプターの status 取得 (MAC02 で差し込む)。未設定なら Hub イベントだけで回す */
  getExecStatus?: (lease: ActiveLease) => Promise<{
    state: string;
    questions?: string[];
    note?: string;
    last_activity_at?: string;
  } | null>;
  /** FIX-11: 報告のやり直しを求める送信 (register が差し込む) */
  sendExec?: (lease: ActiveLease, text: string) => Promise<void>;
}

export interface WakeTickResult {
  appended: number;
  woke: boolean;
  notified: boolean;
  resent: number;
}

function wakeLogHas(key: string): boolean {
  return state.wakeLog.some((entry) => entry.note === `wake:${key}`);
}

function pushWakeLog(now: Date, note: string): void {
  state.wakeLog = [...state.wakeLog, { at: now.toISOString(), note }].slice(-200);
}

function lastWakeAt(): number {
  const wakes = state.wakeLog.filter((entry) => entry.note.startsWith("wake:"));
  const last = wakes[wakes.length - 1];
  return last ? Date.parse(last.at) : 0;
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

  // RL-07: SSH 証明書の取り直し (前回から50分以上空いているときだけ動く)
  await maybeSetupSsh(caps, hubUrl).catch(() => undefined);

  const reasons: string[] = [];
  const wakeKeys: string[] = [];
  const appendLines: string[] = [];
  const statusWakes: { id: string; error: string }[] = [];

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
      const st = String(ev.payload.state ?? "");
      appendLines.push(`Worker の状態が変わりました: ${ev.lease_id ?? ""} → ${st}`);
      if (WAKE_ATTENTION_STATES.includes(st)) {
        reasons.push(`Worker ${ev.lease_id ?? ""} が ${st} になりました`);
        wakeKeys.push(`worker:${ev.lease_id}:${st}:${ev.seq}`);
      }
    } else if (ev.type === "artifact" && ev.payload.kind === "pr") {
      const to = String(ev.payload.to ?? "");
      const ref = String(ev.payload.ref ?? "");
      if (PR_ATTENTION_STATES.includes(to) || to === "merged" || to === "closed") {
        appendLines.push(`PR ${ref} が ${to} になりました`);
      }
      // PR-06: 起床は task_id のある PR が要対応か merged / closed に変わったときだけ。
      // task_id のない PR (人間が作ったものなど) は記録だけで起こさない
      if (ev.task_id && (PR_ATTENTION_STATES.includes(to) || to === "merged" || to === "closed")) {
        reasons.push(`PR ${ref} が ${to} になりました`);
        wakeKeys.push(`pr:${ref}:${to}:${ev.seq}`);
        // PR-05: 差し戻しが3回を超えたら question_to_human を登録する
        if (to === "ci_failing" || to === "changes_requested") {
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
      }
    } else if (ev.type === "project.repo_changed") {
      // PR-06 / GH-08: リポジトリ側の変化が記録されたら起こす
      const repo = String(ev.payload.repo ?? "");
      appendLines.push(`リポジトリに変化がありました: ${repo}`);
      reasons.push(`リポジトリ ${repo} に変化がありました (project.repo_changed)`);
      wakeKeys.push(`repo_changed:${ev.seq}`);
    }
  }
  state.eventCursor = String(maxSeq);

  // WK-03: 有効な lease ごとにアダプターの status を呼び、前回と変わっていれば記録する
  if (deps.getExecStatus) {
    const leasesOut = (await hubGet(fetch, hubUrl, "/v1/leases", { status: "active" }).catch(
      () => ({
        items: [] as ActiveLease[],
      }),
    )) as { items?: ActiveLease[] };
    // WK-10: 停滞の検知は executor の kind が muse のときだけ
    const kindById = new Map<string, string>();
    if ((leasesOut.items ?? []).length > 0) {
      const execOut = (await hubGet(fetch, hubUrl, "/v1/executors").catch(() => ({
        items: [] as { id: string; kind?: string }[],
      }))) as { items?: { id: string; kind?: string }[] };
      for (const e of execOut.items ?? []) if (e.kind) kindById.set(e.id, e.kind);
    }
    for (const lease of leasesOut.items ?? []) {
      let failure: string | null = null;
      const status = await deps.getExecStatus(lease).catch((e: unknown) => {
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
        const quiet =
          sameError && now.getTime() - Date.parse(woke?.at ?? "") < STATUS_FAILURE_REWAKE_MS;
        if (count >= STATUS_FAILURE_LIMIT && !quiet) {
          reasons.push(`${lease.id}（${lease.executor_id}）の状態を取れません：${failure}`);
          wakeKeys.push(`status-fail:${lease.id}:${now.getTime()}`);
          statusWakes.push({ id: lease.id, error: failure });
        }
        continue;
      }
      if (state.statusFailures[lease.id]) {
        const rest = { ...state.statusFailures };
        delete rest[lease.id];
        state.statusFailures = rest;
      }
      if (!status) continue;
      // Muse 側の応答エラーは、Conductor を起こさず mod が自分で続きを頼む。
      // 同じエラーが MUSE_ERROR_WAKE_COUNT 回続いたときだけ Conductor を起こす
      const isMuseError =
        status.state === "needs_input" &&
        (status.questions ?? []).some((q) => q.includes(MUSE_ERROR_MESSAGE));
      if (!isMuseError && state.museErrorRetries[lease.id]) {
        const retries = { ...state.museErrorRetries };
        delete retries[lease.id];
        state.museErrorRetries = retries;
      }
      if (isMuseError && deps.sendExec) {
        const count = (state.museErrorRetries[lease.id] ?? 0) + 1;
        state.museErrorRetries = { ...state.museErrorRetries, [lease.id]: count };
        if (count < MUSE_ERROR_WAKE_COUNT) {
          await deps.sendExec(lease, MUSE_ERROR_RETRY_TEXT).catch(() => undefined);
          appendLines.push(
            `Worker ${lease.id} の応答がエラーで途切れたため、mod が続きを頼みました (${count}/${MUSE_ERROR_WAKE_COUNT})`,
          );
          continue;
        }
        if (!wakeLogHas(`worker:${lease.id}:museerror`)) {
          reasons.push(
            `Worker ${lease.id} の Muse 側の応答エラーが ${count} 回続いています：${(status.questions ?? []).join(" / ")}`,
          );
          wakeKeys.push(`worker:${lease.id}:museerror`);
        }
        continue;
      }
      // FIX-11: 報告が無い needs_input は、まず Worker へ報告のやり直しを求める (最大2回)
      const noReport =
        status.state === "needs_input" &&
        (status.questions ?? []).some((q) => q.includes(NO_REPORT_MESSAGE));
      if (status.state !== "needs_input" && state.reportRetries[lease.id]) {
        const retries = { ...state.reportRetries };
        delete retries[lease.id];
        state.reportRetries = retries;
      }
      if (noReport && deps.sendExec) {
        const retries = state.reportRetries[lease.id] ?? 0;
        if (retries < REPORT_RETRY_LIMIT) {
          state.reportRetries = { ...state.reportRetries, [lease.id]: retries + 1 };
          await deps.sendExec(lease, REPORT_RETRY_TEXT).catch(() => undefined);
          appendLines.push(
            `Worker ${lease.id} へ報告のやり直しを求めました (${retries + 1}/${REPORT_RETRY_LIMIT})`,
          );
          continue;
        }
        // 上限に達したら通常の注意喚起へ落とす (専用キーで一度だけ起こす)
        if (!wakeLogHas(`worker:${lease.id}:noreport`)) {
          reasons.push(
            `Worker ${lease.id} が報告のないまま、やり直しの上限 (${REPORT_RETRY_LIMIT}回) に達しました`,
          );
          wakeKeys.push(`worker:${lease.id}:noreport`);
        }
        continue;
      }
      // WK-10 改: muse の working の中身 (そのスレッド自身の発言) が変わらなければ停滞として
      // 数える。パネルの項目は他のスレッドの動きでも変わるため数えない (同じ停滞では2回起こさない)
      if (kindById.get(lease.executor_id) === "muse" && status.state === "working") {
        const content = museStallContent(status.note);
        const stall = state.museStall[lease.id];
        if (!stall || stall.content !== content) {
          state.museStall = {
            ...state.museStall,
            [lease.id]: { content, since: now.toISOString(), woke: false },
          };
        } else if (
          deps.sendExec &&
          !stall.nudgedAt &&
          now.getTime() - Date.parse(stall.since) >= MUSE_NUDGE_MS
        ) {
          // 人間や Conductor が気づくのを待たず、まず mod が急かす (急かせば中身が変わり数え直しになる)
          await deps.sendExec(lease, MUSE_NUDGE_TEXT).catch(() => undefined);
          appendLines.push(`${lease.id}（muse）が10分動かないため、mod が急かしました`);
          state.museStall = {
            ...state.museStall,
            [lease.id]: { ...stall, nudgedAt: now.toISOString() },
          };
        } else if (
          !stall.woke &&
          (stall.nudgedAt
            ? now.getTime() - Date.parse(stall.nudgedAt) >= MUSE_AFTER_NUDGE_MS
            : now.getTime() - Date.parse(stall.since) >= MUSE_STALL_MS)
        ) {
          const minutes = Math.floor((now.getTime() - Date.parse(stall.since)) / 60_000);
          const detail = content.replace(/^Muse のスレッド: /, "");
          reasons.push(
            `${lease.id}（muse）が ${minutes} 分動いていません${stall.nudgedAt ? "（mod が急かしても動きません）" : ""}${detail ? `：${detail}` : ""}`,
          );
          wakeKeys.push(`muse-stall:${lease.id}:${stall.since}`);
          state.museStall = { ...state.museStall, [lease.id]: { ...stall, woke: true } };
        }
      } else if (state.museStall[lease.id]) {
        const rest = { ...state.museStall };
        delete rest[lease.id];
        state.museStall = rest;
      }
      // いまの作業の1行と最後の動きを、変わったときだけ Hub へ送る (Console が出す)
      await reportLeaseActivity(
        caps,
        hubUrl,
        lease.id,
        status,
        now,
        state.museStall[lease.id]?.since,
      );
      const prev = state.execStatusCache[lease.id];
      const lastActivityAt = status.last_activity_at ?? prev?.lastActivityAt;
      if (prev?.state === status.state) {
        state.execStatusCache = {
          ...state.execStatusCache,
          [lease.id]: { ...prev, lastActivityAt },
        };
        // FIX-62: 記録済みの状態へ戻ったら、保留中の変化は無かったことにする
        if (state.execStatusPending[lease.id]) {
          const restPending = { ...state.execStatusPending };
          delete restPending[lease.id];
          state.execStatusPending = restPending;
        }
        continue;
      }
      // FIX-62: needs_input と failed への変化は、2回続けて同じ状態を見てから記録・通知する。
      // ステップの合間にパネルが一瞬 idle に見えるだけの揺れを、経過 (worker.status) と
      // 起こしに残さない。finished など、それ以外の状態への変化は今まで通りすぐ記録する
      if (status.state === "needs_input" || status.state === "failed") {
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
          continue;
        }
      }
      // 記録が決まったら保留は消す
      if (state.execStatusPending[lease.id]) {
        const restPending = { ...state.execStatusPending };
        delete restPending[lease.id];
        state.execStatusPending = restPending;
      }
      // FIX-43: 鍵は状態の変化ごとに一意にする (同じ lease の2回目の変化も起こす)
      const changes = (prev?.changes ?? 0) + 1;
      // 起動し直した後の最初の観測は、いつからその状態かが分からないので lease の取得時刻を使う
      const since = prev ? now.toISOString() : (lease.acquired_at ?? now.toISOString());
      state.execStatusCache = {
        ...state.execStatusCache,
        [lease.id]: {
          state: status.state,
          changes,
          since,
          lastActivityAt,
          activityText: prev?.activityText,
        },
      };
      await hubPost(fetch, hubUrl, "/v1/events", {
        type: "worker.status",
        lease_id: lease.id,
        task_id: lease.task_id,
        payload: { state: status.state },
      }).catch(() => undefined);
      appendLines.push(`Worker の状態が変わりました: ${lease.id} → ${status.state}`);
      if (WAKE_ATTENTION_STATES.includes(status.state)) {
        // 許可のカードなどの判断材料は、求めている内容の文ごと通知に入れる
        const detail =
          status.state === "needs_input" && (status.questions ?? []).length > 0
            ? `：${(status.questions ?? []).join(" / ")}`
            : "";
        reasons.push(`Worker ${lease.id} が ${status.state} になりました${detail}`);
        wakeKeys.push(`worker:${lease.id}:${status.state}:poll:${changes}`);
      }
    }
  }

  // CN-08: Console からの未読の発言を見つけたら、待ち受けと同じ関数で1件ずつ渡す (FIX-63)
  const consoleOut = (await hubGet(fetch, hubUrl, "/v1/console/messages", {
    pending: "1",
  }).catch(() => ({ items: [] as ConsoleWaitMessage[] }))) as { items?: ConsoleWaitMessage[] };
  for (const msg of consoleOut.items ?? []) {
    if (!(await deliverConsoleMessage(caps, hubUrl, msg, now.getTime()))) continue;
    result.woke = true;
    appendLines.push(`Console で人間が発言しました: ${msg.action} ${msg.ref ?? ""}`);
  }
  // FIX-63: 渡したのに会話に入っていない発言を渡し直す
  await confirmAndRedeliver(caps, hubUrl, now.getTime()).catch(() => undefined);
  const hasConsoleMessage = false;

  // 人間の訂正・苦情 (rule_candidate) は拾うだけでは直らないので、意図と原因を考えさせる
  const rules = (await hubGet(fetch, hubUrl, "/v1/agenda", { status: "open" }).catch(() => ({
    items: [] as { id: string; kind: string; content: string }[],
  }))) as { items?: { id: string; kind: string; content: string }[] };
  const freshRules = (rules.items ?? []).filter(
    (a) => a.kind === "rule_candidate" && !wakeLogHas(`rule:${a.id}`),
  );
  if (freshRules.length > 0) {
    reasons.push(
      `人間の訂正・苦情が ${freshRules.length} 件あります。それぞれ意図と原因を考え、原因が Quartetto の仕組みにあれば直すかタスクにして、済んだら agenda を done にしてください：\n${freshRules
        .slice(0, RULE_CANDIDATES_PER_WAKE)
        .map((a) => `  - ${a.id}：${a.content}`)
        .join("\n")}`,
    );
    for (const a of freshRules) wakeKeys.push(`rule:${a.id}`);
  }

  // WK-04 (agenda の期限・pool の停止明け) と WK-06 (新しい質問の通知) は summary で見る
  const summary = (await hubGet(fetch, hubUrl, "/v1/summary").catch(
    () => null,
  )) as SummaryShape | null;
  if (summary) {
    state.summaryCache = summary as Record<string, unknown>;
    caps.uiStatus(statusLineText(summary));
    for (const due of summary.agenda?.due ?? []) {
      reasons.push(`agenda の期限が来ました: ${due.content}`);
      wakeKeys.push(`agenda:${due.id}`);
    }
    for (const pool of summary.pools ?? []) {
      if (pool.paused_until && pool.paused_until <= now.toISOString()) {
        reasons.push(`pool ${pool.id} の停止が明けました`);
        wakeKeys.push(`pool:${pool.id}:${pool.paused_until}`);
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

  // 閉じた lease の Worker の常駐が残っていれば片付ける (30分おき)
  const sweep = await sweepStaleHosts(caps, hubUrl, now.getTime()).catch(() => null);
  for (const s of sweep?.swept ?? []) {
    appendLines.push(`${s.host} に残っていた Worker の常駐を片付けました：${s.removed.join("、")}`);
  }
  for (const host of sweep?.ghRepaired ?? []) {
    appendLines.push(
      `${host} の GitHub の認証が切れていたので、ほかの Mac のトークンで入れ直しました`,
    );
  }
  for (const host of sweep?.ghBroken ?? []) {
    reasons.push(
      `${host} の GitHub の認証が切れていて、自動では入れ直せませんでした。認証の生きている Mac がありません（gh auth status）`,
    );
    wakeKeys.push(`gh-auth:${host}:${now.toISOString().slice(0, 10)}`);
  }

  // 使用量は全 source を一括で測る (pool ごとに測り方・周期・止めるかが違う)。
  // 水準が変わった source だけが起こす
  let usageWake = false;
  const usageResult = await usageTicks(caps, hubUrl, now).catch(() => null);
  for (const wake of usageResult?.wakes ?? []) {
    reasons.push(wake.reason);
    wakeKeys.push(wake.key);
    usageWake = true;
  }

  // CX-03: 差分だけを1行ずつ追加する。同じ内容を2回追加しない (cursor とポーリングの比較で担保)
  for (const line of appendLines) {
    caps.uiLog(line);
    result.appended += 1;
  }

  // WK-05: 条件を満たしたら [qt-wake] で起こす。同じイベントで2回起こさず、最短5分間隔
  // CN-12 (3): WK-05 の最短5分の間隔は Console の発言には掛けない
  const freshKeys = wakeKeys.filter((key) => !wakeLogHas(key));
  if (reasons.length > 0 && freshKeys.length > 0) {
    if (hasConsoleMessage || usageWake || now.getTime() - lastWakeAt() >= WAKE_MIN_INTERVAL_MS) {
      await caps.promptSubmit(
        await withBrief(
          caps,
          hubUrl,
          `[qt-wake] 確認してください:\n${reasons.map((r) => `- ${r}`).join("\n")}`,
        ),
      );
      for (const key of freshKeys) pushWakeLog(now, `wake:${key}`);
      for (const { id, error } of statusWakes) {
        const cur = state.statusFailures[id];
        if (cur) {
          state.statusFailures = {
            ...state.statusFailures,
            [id]: { ...cur, woke: { at: now.toISOString(), error } },
          };
        }
      }
      result.woke = true;
    }
  }

  return result;
}

/**
 * WK-09: セッション開始時に、Hub に active な lease か期限の来た agenda があれば
 * 1回だけ [qt-wake] で知らせる。WK-05 の最短5分の間隔は掛けない
 */
export async function wakeOnSessionStart(
  caps: Caps,
  hubUrl: string,
  deps: WakeDeps = {},
): Promise<boolean> {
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
  // 続きが無くても起こす。起こさないと、起動し直す前に約束した確かめ等が誰にも拾われない
  const lines = ["[qt-wake] 起動し直しました。続きを進めてください"];
  const afterRestart = await readAfterRestart(caps);
  if (afterRestart) {
    lines.push("起動し直す前に残した「起動し直した後にやること」：", afterRestart.text);
  }
  const unreadable = await unreadableRoot(caps);
  if (unreadable) {
    lines.push(
      `- 作業コピー ${unreadable} を読めません（claude の本体が入れ替わって macOS の書類フォルダの許可が外れた恐れ）`,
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
    const executor = nameById.get(lease.executor_id) ?? lease.executor_id;
    lines.push(`- lease ${lease.id}（${executor}）${title ? `: ${title}` : ""}`);
  }
  for (const d of due) lines.push(`- agenda: ${d.content}`);
  // FIX-68: 起動直後は見回りがまだ回っていないので、ブリーフの前に Worker の状態をその場で取る
  if (deps.getExecStatus) {
    for (const lease of leases) {
      const status = await deps.getExecStatus(lease).catch(() => null);
      if (status) {
        const prev = state.execStatusCache[lease.id];
        state.execStatusCache = {
          ...state.execStatusCache,
          [lease.id]: {
            ...prev,
            state: status.state,
            since: prev?.since ?? lease.acquired_at,
            lastActivityAt: status.last_activity_at ?? prev?.lastActivityAt,
          },
        };
        await reportLeaseActivity(caps, hubUrl, lease.id, status, new Date());
      }
    }
  }
  await caps.promptSubmit(await withBrief(caps, hubUrl, lines.join("\n")));
  if (afterRestart) {
    await caps.processRun(["rm", "-f", afterRestart.path]).catch(() => undefined);
  }
  return true;
}

/** 起動し直す前に Conductor が残す「起動し直した後にやること」(ホームの下) */
export const AFTER_RESTART_FILE = ".local/share/quartetto/after-restart.md";

async function readAfterRestart(caps: Caps): Promise<{ path: string; text: string } | null> {
  const h = await caps.processRun(["printenv", "HOME"]).catch(() => null);
  const home = h && h.exitCode === 0 ? h.stdout.trim() : "";
  if (!home) return null;
  const path = `${home}/${AFTER_RESTART_FILE}`;
  try {
    const text = (await caps.fsRead(path)).trim();
    return text ? { path, text } : null;
  } catch {
    return null;
  }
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

/** WK-01: 起床ループを始める */
export function startWakeLoop(caps: Caps, hubUrl: string, deps: WakeDeps = {}): void {
  void initEventCursor(caps, hubUrl).catch(() => undefined);
  caps.clockEvery(WAKE_INTERVAL_MS, () => {
    void wakeTick(caps, hubUrl, deps).catch(() => undefined);
  });
}
