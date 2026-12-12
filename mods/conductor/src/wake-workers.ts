import { autoPermissionApproval } from "@quartetto/core/pure/permission-approval";
import { hubGet } from "./hub-client.js";
import { observeMotion } from "./lease-motion.js";
import { reportKeyOf } from "./report-seen.js";
import { noteRestingPoll, skipRestingPoll } from "./resting-poll.js";
import { state } from "./state.js";
import { STATUS_ERROR_HEAD } from "./wake-context.js";
import type { ActiveLease, WakeContext, WakeDeps } from "./wake-context.js";
import { checkWorkerReport } from "./wake-reports.js";
import { makeWatch } from "./wake-stall.js";
import {
  STATUS_FAILURE_LIMIT,
  STATUS_FAILURE_REWAKE_MS,
  recordWorkerStatus,
} from "./wake-worker-state.js";

async function pollWorker(
  ctx: WakeContext,
  lease: ActiveLease,
  kind: string | undefined,
  getStatus: NonNullable<WakeDeps["getExecStatus"]>,
  { watchStill, recordWatch }: ReturnType<typeof makeWatch>,
): Promise<void> {
  const { deps, now, t, add, leaseOpen } = ctx;
  const label = `${lease.id}（${lease.executor_id}）`;
  // 引かない休みの lease も、記録した動きで見張る
  if (skipRestingPoll(lease.id, kind)) {
    await watchStill(lease, label, kind, state.execStatusCache[lease.id]?.state ?? "", "");
    return;
  }
  noteRestingPoll(lease.id, now);
  let failure: string | null = null;
  const status = await getStatus(lease).catch((e: unknown) => {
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
    return;
  }
  if (state.statusFailures[lease.id]) {
    const rest = { ...state.statusFailures };
    delete rest[lease.id];
    state.statusFailures = rest;
  }
  if (!status) return;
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
    return;
  }
  if ((status.note ?? "").includes("状態を読めませんでした")) return;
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
    return;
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
      return;
    }
  }

  const checked = await checkWorkerReport(ctx, lease, label, status, kind, recordWatch);
  if (checked) await recordWorkerStatus(ctx, lease, label, checked, kind, approvalKey, watchStill);
}

export async function monitorWorkers(ctx: WakeContext): Promise<void> {
  const { hubUrl, deps, fetch } = ctx;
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
    const watch = makeWatch(ctx);
    for (const lease of leasesOut.items ?? [])
      await pollWorker(ctx, lease, kindById.get(lease.executor_id), deps.getExecStatus, watch);
  }
}
