import { limitHandoffOf } from "@quartetto/core/pure/operations";
import { symptomsDetail } from "./acceptance.js";
import { hubPost } from "./hub-client.js";
import { threadContent } from "./lease-motion.js";
import { reportKeyOf, reportPayload } from "./report-seen.js";
import { state } from "./state.js";
import type { ActiveLease, ObservedWorker, WakeContext } from "./wake-context.js";
import { enqueue, forgetSeen, hasSeen } from "./wake-queue.js";
import { reportLeaseActivity } from "./wake-reports.js";
import type { makeWatch } from "./wake-stall.js";

export const WAKE_ATTENTION_STATES = ["needs_input", "usage_limited", "finished", "failed"];

/** 起動し直した後に記録の無い lease の「この状態になった時刻」。finished は最後に動いた時刻で、ほかは分からない */
export function restartedSince(status: {
  state: string;
  last_activity_at?: string | null;
}): string | undefined {
  return status.state === "finished" ? (status.last_activity_at ?? undefined) : undefined;
}

/** WK-08: status の失敗がこの回数続いたら起こす */
export const STATUS_FAILURE_LIMIT = 2;

/** FIX-62: needs_input / failed への変化は、この回数続けて同じ状態を見てから記録・通知する (見回り2分間隔で最大4分の遅れ) */
export const STATUS_CONFIRM_COUNT = 2;

/** WK-08: 同じ失敗の文で起こし直すまでの間隔 */
export const STATUS_FAILURE_REWAKE_MS = 30 * 60_000;

/** Worker の状態の変化を控えに入れる。同じ状態を2度は起こさない (起動し直しをまたいでも) */
/** 起こしの Worker の節の1行に添える中身。判断材料の問いと、落ちた理由 (エージェントに届かないなど) を文ごと入れる */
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
  const handoff =
    status.state === "usage_limited" && agentKind
      ? limitHandoffOf(state.operations, agentKind)
      : null;
  if (handoff) {
    return `：qt_exec_cancel で閉じ、進み具合を書き添えて同じホストの ${handoff} に引き継いでください`;
  }
  return "";
}

/** カード本文を既読の鍵に残さず、替わりだけを見分けるため */
function approvalKeyHash(approvalKey: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < approvalKey.length; i++) {
    hash ^= approvalKey.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function enqueueWorkerState(
  lease: string,
  label: string,
  st: string,
  detail: string,
  now: number,
  options: { reportKey?: string; approvalKey?: string; action?: string; runner?: boolean } = {},
): void {
  const suffix = [
    ...(options.reportKey ? [options.reportKey] : []),
    ...(options.approvalKey !== undefined ? [approvalKeyHash(options.approvalKey)] : []),
  ];
  const seen =
    suffix.length > 0 ? `wstate:${lease}:${st}:${suffix.join(":")}` : `wstate:${lease}:${st}`;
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
      // Runner の終了報告と lease の返却は同時なので、返却済みでも終了通知を届ける。
      recheck: options.runner
        ? st === "finished" || st === "failed"
          ? undefined
          : { check: "lease-open", refs: [lease] }
        : {
            check: "worker-state",
            refs: [lease],
            state: st,
            ...(options.reportKey ? { reportKey: options.reportKey } : {}),
            ...(options.approvalKey !== undefined ? { approvalKey: options.approvalKey } : {}),
          },
    },
    now,
  );
}

export async function recordWorkerStatus(
  ctx: WakeContext,
  lease: ActiveLease,
  label: string,
  status: ObservedWorker,
  kind: string | undefined,
  approvalKey: string | undefined,
  watchStill: ReturnType<typeof makeWatch>["watchStill"],
): Promise<void> {
  const { caps, hubUrl, now, t, fetch, appendLines } = ctx;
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
        autoApprovalFailedRequest:
          approvalKey && prev.autoApprovalFailedRequest === approvalKey
            ? prev.autoApprovalFailedRequest
            : undefined,
        autoApprovalFailedAt:
          approvalKey && prev.autoApprovalFailedRequest === approvalKey
            ? prev.autoApprovalFailedAt
            : undefined,
      },
    };
    if (state.execStatusPending[lease.id]) {
      const restPending = { ...state.execStatusPending };
      delete restPending[lease.id];
      state.execStatusPending = restPending;
    }
    await watchStill(lease, label, kind, status.state, threadContent(status.note));
    return;
  }
  // FIX-62: needs_input と failed への変化は、2回続けて同じ状態を見てから記録・通知する。
  // ステップの合間にパネルが一瞬 idle に見えるだけの揺れを、経過と起こしに残さない
  if ((status.state === "needs_input" && !status.approval_waiting) || status.state === "failed") {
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
      return;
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
      autoApprovalFailedRequest:
        approvalKey && prev?.autoApprovalFailedRequest === approvalKey
          ? prev.autoApprovalFailedRequest
          : undefined,
      autoApprovalFailedAt:
        approvalKey && prev?.autoApprovalFailedRequest === approvalKey
          ? prev.autoApprovalFailedAt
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
    workerStateDetail(status, lease.agent_id) + symptoms,
    t,
    {
      reportKey: status.state === "finished" ? reportKey : undefined,
      approvalKey,
      ...(status.approval_waiting
        ? { action: "approval_waiting" }
        : status.deliverable_waiting
          ? { action: "deliverable_waiting" }
          : {}),
    },
  );
}
