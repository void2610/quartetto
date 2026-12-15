import type { HubFetch } from "./caps.js";
import { hubPost } from "./hub-client.js";
// 送っても Worker に届かず止まったままのことがあるので、送ったことは動きに数えない
import { state } from "./state.js";

/** Worker 側の中身がこの長さ変わらなければ Conductor を起こす */
export const LEASE_STILL_MS = 10 * 60_000;
/** 急かせる Worker (作業中の Muse) は、終わらない計算を黙って待つのを人間が手で止める前に止める */
export const NUDGE_STILL_MS = 5 * 60_000;
/** スレッドの経過がコマンドの実行中を示す間は、UE のビルドや焼き込みを途中で殺さないよう長く待ってから止める */
export const COMMAND_STILL_MS = 20 * 60_000;
/** 作業中と読める信号が見える間・作業中か判定できない間は、この長さを超えるまで急かさずに待つ */
export const ACTIVE_DEFER_MS = 30 * 60_000;
/** この間に同じ lease を2回止めたら、同じ待ち方の繰り返しなので Conductor を起こす */
export const NUDGE_REPEAT_MS = 30 * 60_000;
/** 急かしても動かないとき、Conductor を起こすまでの長さ */
export const AFTER_NUDGE_MS = 5 * 60_000;
/** 起こしても動かないままなら、この間隔で起こし直す */
export const STILL_REWAKE_MS = 60 * 60_000;
/** Conductor が起こしを処理中でも、この長さを超えたら止まりとして起こす */
export const HANDLED_CAP_MS = 30 * 60_000;

export interface MotionStatus {
  state: string;
  note?: string;
  last_activity_at?: string | null;
  report?: { status?: string; summary?: string };
  stop_visible?: boolean | null;
  busy?: boolean | null;
  panel_status?: string | null;
  panel_state?: "unknown";
  last_message_head?: string | null;
  thread_open_items?: number | null;
  panel_active_last?: string | null;
  permission_request?: string;
  permission_chat_title?: string;
}

/** パネル由来の note は他のスレッドの項目の文が混ざるので数えず、"Muse のスレッド: …" の note だけを中身にする */
export function threadContent(note: string | undefined): string {
  if (!note) return "";
  return note.startsWith("Muse のスレッド:") ? note : "";
}

/** 経過の最後の行がコマンドの実行中なら、そのコマンドの文 (Muse の画面で切れた頭) を返す。
 *  content が経過の行そのもの (panel_active_last) のときも同じ形で読める */
export function runningCommand(content: string): string | null {
  const steps = content.split(" / 経過: ")[1] ?? content;
  const hit = steps.split(" → ").at(-1) ?? "";
  if (!/を実行しています|は実行中です/.test(hit)) return null;
  const quoted = hit.match(/\u2068+([^\u2068\u2069]+)\u2069/)?.[1];
  return (quoted ?? hit).trim().slice(0, 120) || null;
}

/** Worker 側の動きの見分け。状態・最後の動きの時刻・スレッドの最後の発言・報告・承認カードのどれかが変われば動いた */
export function motionKey(status: MotionStatus): string {
  const report = status.report
    ? `${status.report.status ?? ""}:${(status.report.summary ?? "").slice(0, 200)}`
    : "";
  return [
    status.state,
    status.last_activity_at ?? "",
    threadContent(status.note),
    report,
    status.permission_chat_title ?? "",
    status.permission_request ?? "",
  ].join("\u0001");
}

/** 引いた status を残す。停滞は見張りが実際に観測した時刻から数える */
export function observeMotion(leaseId: string, status: MotionStatus, now: Date): void {
  const key = motionKey(status);
  const prev = state.leaseMotion[leaseId];
  const panelUnknown = status.panel_state === "unknown" || status.panel_status === "unknown";
  const signals = {
    stopVisible: status.stop_visible ?? null,
    busy: panelUnknown ? null : (status.busy ?? null),
    panelStatus: panelUnknown ? "unknown" : (status.panel_status ?? null),
    panelState: panelUnknown ? ("unknown" as const) : undefined,
    lastMessageHead: status.last_message_head ?? null,
    threadOpenItems: panelUnknown ? null : (status.thread_open_items ?? null),
    panelActiveLast: panelUnknown ? null : (status.panel_active_last ?? null),
  };
  const running = panelUnknown
    ? null
    : (runningCommand(threadContent(status.note)) ??
      (status.panel_active_last ? runningCommand(status.panel_active_last) : null));
  // 中身が同じでも信号は変わるので、停滞の数え直しをせずに信号と実行中だけ合わせる
  if (prev?.key === key) {
    const next = { ...prev, ...signals };
    if (running) next.running = running;
    else next.running = undefined;
    state.leaseMotion = { ...state.leaseMotion, [leaseId]: next };
    return;
  }
  const museWorking =
    status.state === "working" &&
    (status.stop_visible !== undefined || status.thread_open_items !== undefined);
  const since =
    prev || museWorking ? now.toISOString() : (status.last_activity_at ?? now.toISOString());
  state.leaseMotion = {
    ...state.leaseMotion,
    [leaseId]: { key, since, ...(running ? { running } : {}), ...signals },
  };
}

/** 急かし・待ちの出来事に載せる、その時点で読めていた信号 */
export function watchSignalPayload(
  leaseId: string,
  silentMinutes: number,
): Record<string, unknown> {
  const m = state.leaseMotion[leaseId];
  return {
    stop_visible: m?.stopVisible ?? null,
    busy: m?.busy ?? null,
    panel_status: m?.panelStatus ?? null,
    panel_state: m?.panelState ?? null,
    last_message_head: m?.lastMessageHead ?? null,
    thread_open_items: m?.threadOpenItems ?? null,
    panel_active_last: m?.panelActiveLast ?? null,
    silent_minutes: silentMinutes,
  };
}

/** Worker へ送った (文・承認・拒否・止める) 時刻を残す。動きには数えず、状態の控えは古いものとして無効化する */
export function noteSent(
  leaseId: string,
  now: Date,
  options: { nextState?: string; stage?: boolean } = {},
): void {
  const nextState = options.nextState ?? "working";
  if (options.stage !== false) {
    state.leaseEpoch = { ...state.leaseEpoch, [leaseId]: (state.leaseEpoch[leaseId] ?? 0) + 1 };
  }
  const prev = state.leaseMotion[leaseId];
  state.leaseMotion = {
    ...state.leaseMotion,
    [leaseId]: {
      key: prev?.key ?? "",
      since: prev?.since ?? now.toISOString(),
      ...prev,
      sentAt: now.toISOString(),
      handledAt: undefined,
    },
  };
  const cached = state.execStatusCache[leaseId];
  state.execStatusCache = {
    ...state.execStatusCache,
    [leaseId]: {
      ...cached,
      state: nextState,
      since: now.toISOString(),
      observedAt: now.getTime(),
      epoch: state.leaseEpoch[leaseId] ?? 0,
    },
  };
}

/** その lease の起こしが Conductor に届いた時刻を残す */
export function noteHandled(leaseId: string, now: Date): void {
  const m = state.leaseMotion[leaseId];
  if (!m) return;
  state.leaseMotion = {
    ...state.leaseMotion,
    [leaseId]: { ...m, handledAt: now.toISOString() },
  };
}

/** 送った後、Worker が動いたのをまだ見ていないか */
export function awaitingReaction(leaseId: string): boolean {
  const m = state.leaseMotion[leaseId];
  if (!m?.sentAt) return false;
  return Date.parse(m.sentAt) >= Date.parse(m.since);
}

/** 急かした時刻を残し、NUDGE_REPEAT_MS のうちに前にも急かしていればその時刻を返す */
export function noteNudged(leaseId: string, now: Date): string | null {
  const prevAt = state.leaseNudgedAt[leaseId];
  const repeated = prevAt && now.getTime() - Date.parse(prevAt) < NUDGE_REPEAT_MS ? prevAt : null;
  state.leaseNudgedAt = { ...state.leaseNudgedAt, [leaseId]: now.toISOString() };
  const m = state.leaseMotion[leaseId];
  if (m) {
    state.leaseMotion = { ...state.leaseMotion, [leaseId]: { ...m, nudgedAt: now.toISOString() } };
  }
  return repeated;
}

export type StillAction =
  | { kind: "nudge"; silentMinutes: number }
  | { kind: "defer"; silentMinutes: number; since: string }
  | {
      kind: "wake";
      minutes: number;
      since: string;
      round: number;
      nudged: boolean;
      sentAfter: boolean;
    };

/** 動かない長さから、いま取る手を決める。canNudge は作業中で mod が急かせるエージェントのとき */
export function stillAction(
  leaseId: string,
  now: Date,
  canNudge: boolean,
  workerState?: string,
): StillAction | null {
  const m = state.leaseMotion[leaseId];
  if (!m) return null;
  const since = Date.parse(m.since);
  if (!Number.isFinite(since)) return null;
  const still = now.getTime() - since;
  const nudgedAt = m.nudgedAt ? Date.parse(m.nudgedAt) : Number.NaN;
  const nudged = Number.isFinite(nudgedAt) && nudgedAt >= since;
  const handledAt = m.handledAt ? Date.parse(m.handledAt) : Number.NaN;
  const handled = Number.isFinite(handledAt) && handledAt >= since;
  const turnCompletedAt = state.turnCompletedAt ? Date.parse(state.turnCompletedAt) : Number.NaN;
  const handledBase =
    handled && Number.isFinite(turnCompletedAt) && turnCompletedAt >= handledAt
      ? turnCompletedAt
      : handledAt;
  // Conductor がこの起こしを処理している間は止まりにせず、ターンが終わってから数え直す (上限30分)
  if (handled && state.conductorWorking && now.getTime() - handledAt < HANDLED_CAP_MS) {
    return null;
  }
  if (canNudge && !nudged) {
    if (still < (m.running ? COMMAND_STILL_MS : NUDGE_STILL_MS)) return null;
    const silentMinutes = Math.floor(still / 60_000);
    // 長いコマンドの最中は発言が出ず、停止ボタンも panel の作業中表示も出ない (2026-12-12 実測)。
    // 照合できた未完了項目がある間と、作業中か判定できない間 (信号が読めない) は急かさずに待つ。
    // ただし活動項目を確定できない panel_state unknown 自体は、止まりの判定を早めも遅らせもしない。
    // 会話の変化や last_activity_at (作業ブランチの新しいコミットなど) だけで数える。
    // コマンドの実行中と分かっている場合は上の COMMAND_STILL_MS で急かす (止めずに送る)
    const panelUnknown = m.panelState === "unknown" || m.panelStatus === "unknown";
    const active =
      m.stopVisible === true ||
      (!panelUnknown && (m.busy === true || (m.threadOpenItems ?? 0) >= 1));
    const unknown =
      !panelUnknown &&
      !m.running &&
      (m.threadOpenItems == null || (m.stopVisible == null && m.busy == null));
    if ((active || unknown) && still <= ACTIVE_DEFER_MS) {
      return { kind: "defer", silentMinutes, since: m.since };
    }
    return { kind: "nudge", silentMinutes };
  }
  if (workerState === "working" && !nudged && still >= NUDGE_STILL_MS && still <= ACTIVE_DEFER_MS) {
    return { kind: "defer", silentMinutes: Math.floor(still / 60_000), since: m.since };
  }
  if (still < LEASE_STILL_MS) return null;
  if (handled && !state.conductorWorking && now.getTime() - handledBase < LEASE_STILL_MS) {
    return null;
  }
  if (nudged && now.getTime() - nudgedAt < AFTER_NUDGE_MS) return null;
  const first = nudged ? nudgedAt + AFTER_NUDGE_MS : since + LEASE_STILL_MS;
  return {
    kind: "wake",
    minutes: Math.floor(still / 60_000),
    since: m.since,
    round: Math.max(0, Math.floor((now.getTime() - first) / STILL_REWAKE_MS)),
    nudged,
    sentAfter: awaitingReaction(leaseId),
  };
}

/** 起こしの文。どの状態でも同じ形で、最新の発言を読んで次の手を決めさせる */
export function stillText(
  label: string,
  workerState: string,
  act: { minutes: number; nudged: boolean; sentAfter: boolean },
  detail: string,
  task: string,
): string {
  const notes = [
    workerState,
    act.sentAfter ? "送った後も変化なし" : "",
    act.nudged ? "mod が急かしても動きません" : "",
  ].filter(Boolean);
  return `${label}が ${act.minutes} 分動いていません（${notes.join("・")}）${detail ? `：${detail}` : ""}。タスク：${task}。Worker の最新の発言を読み、送った文が届いたか、答え・次の指示・閉じのどれが要るかを決める。待つなら lease の ID を書いた followup を due_at 付きで置けば、その時刻まで起こし直さない`;
}

export interface FollowupLike {
  kind: string;
  ref?: string | null;
  content?: string;
  due_at?: string | null;
}

/** Conductor が lease かタスクの ID を書いた followup を先の時刻に置いていれば、その時刻まで待つと決めている */
export function waitingByFollowup(agenda: FollowupLike[], ids: string[], now: Date): boolean {
  return agenda.some((a) => {
    if (a.kind !== "followup" || !a.due_at) return false;
    const due = Date.parse(a.due_at);
    if (!Number.isFinite(due) || due <= now.getTime()) return false;
    const text = `${a.ref ?? ""} ${a.content ?? ""}`;
    return ids.some((id) => id !== "" && text.includes(id));
  });
}

/** 送ったことを Hub の Worker 状態にも残し、済み・返事待ちのままにしない */
export async function noteSentAndPostWorking(
  fetch: HubFetch,
  hubUrl: string,
  lease: { id: string; task_id: string | null },
): Promise<void> {
  const wasWorking = state.execStatusCache[lease.id]?.state === "working";
  noteSent(lease.id, new Date());
  if (!wasWorking) {
    await hubPost(fetch, hubUrl, "/v1/events", {
      type: "worker.status",
      lease_id: lease.id,
      task_id: lease.task_id,
      payload: { state: "working", source: "mod", epoch: state.leaseEpoch[lease.id] ?? 0 },
    }).catch(() => undefined);
  }
}
