import { autoPermissionApproval } from "@quartetto/core/pure/permission-approval";
import { hubGet } from "./hub-client.js";
import { observeMotion } from "./lease-motion.js";
import { staleObservation } from "./report-seen.js";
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

export const AUTO_APPROVAL_RETRY_MS = 10 * 60_000;

async function pollWorker(
  ctx: WakeContext,
  lease: ActiveLease,
  kind: string | undefined,
  getStatus: NonNullable<WakeDeps["getExecStatus"]>,
  { watchStill, recordWatch }: ReturnType<typeof makeWatch>,
): Promise<void> {
  const { deps, now, t, add, leaseOpen } = ctx;
  const label = `${lease.id}（${lease.agent_id}）`;
  // 引かない休みの lease も、記録した動きで見張る
  if (!lease.instruction_pending && skipRestingPoll(lease.id, kind)) {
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
  if (staleObservation(lease.id, status)) {
    const cachedBefore = state.execStatusCache[lease.id];
    await watchStill(lease, label, kind, cachedBefore?.state ?? "working", "");
    return;
  }
  if ((status.note ?? "").includes("状態を読めませんでした")) return;
  observeMotion(lease.id, status, now);
  // Runner は自身で報告を登録するため、ここでは重複する検収や権限操作を行わない。
  if (lease.external_ref?.runner_request_id) {
    if (!status.runner_control && status.runner_status === "running" && !lease.instruction_pending)
      await watchStill(lease, label, kind, status.state, status.note ?? "");
    return;
  }
  // 自動で押してよい表に合う承認 (いまは SSH 経由で github・ポート 22 の1行) は、
  // 表に無い求めや押せなかった求めは起こしに出し、失敗は 10 分後に再び試す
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
  const cached = state.execStatusCache[lease.id];
  const retryDue =
    approvalKey !== undefined &&
    cached?.autoApprovalFailedRequest === approvalKey &&
    cached.autoApprovalFailedAt !== undefined &&
    t - cached.autoApprovalFailedAt >= AUTO_APPROVAL_RETRY_MS;
  if (
    autoApproval &&
    deps.approveAutoExec &&
    (cached?.approvalRequest !== approvalKey || retryDue)
  ) {
    const pressed = await deps.approveAutoExec(lease, autoApproval).then(
      (result) => ({ result, reason: null as string | null }),
      (e: unknown) => ({
        result: null,
        // 照合が合わない・ボタンが無いなどの理由を握りつぶさず残す
        reason: e instanceof Error ? e.message : String(e),
      }),
    );
    if (pressed.result) {
      state.execStatusCache = {
        ...state.execStatusCache,
        [lease.id]: {
          ...state.execStatusCache[lease.id],
          autoApprovedRequest: approvalKey,
          autoApprovalFailedRequest: undefined,
          autoApprovalFailedAt: undefined,
        },
      };
      const chatTitle = pressed.result.chat_title ?? status.permission_chat_title ?? null;
      // 実際に押したカードで記録するため、qt-muse の結果を優先する
      const cardKind = pressed.result.card_kind ?? autoApproval.id;
      const button = pressed.result.button ?? autoApproval.button;
      await recordWatch(
        lease,
        "permission_auto_approved",
        `${chatTitle ? `サイドチャット「${chatTitle}」` : "この lease のサブチャット"}で承認「${autoApproval.request}」を「${button}」で自動で許可しました`,
        {
          rule: cardKind,
          card_kind: cardKind,
          button,
          permission_request: status.permission_request ?? autoApproval.request,
          permission_chat_title: chatTitle,
        },
      );
      return;
    }
    const reason = pressed.reason ?? "理由が返りませんでした";
    state.execStatusCache = {
      ...state.execStatusCache,
      [lease.id]: {
        ...state.execStatusCache[lease.id],
        autoApprovalFailedRequest: approvalKey,
        autoApprovalFailedAt: t,
      },
    };
    await recordWatch(
      lease,
      "permission_auto_approval_failed",
      `承認「${autoApproval.request}」の自動承認に失敗しました: ${reason}（10 分後の見回りで再び試します）`,
      {
        rule: autoApproval.id,
        button: autoApproval.button,
        reason,
        permission_request: status.permission_request ?? autoApproval.request,
        permission_chat_title: status.permission_chat_title ?? null,
      },
    );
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
      const execOut = (await hubGet(fetch, hubUrl, "/v1/agents").catch(() => ({
        items: [] as { id: string; kind?: string }[],
      }))) as { items?: { id: string; kind?: string }[] };
      for (const e of execOut.items ?? []) if (e.kind) kindById.set(e.id, e.kind);
    }
    const watch = makeWatch(ctx);
    const capsForRunner = ctx.caps.runtime === "monitor";
    // 整理役の lease は整理役の見回りが持ち、Conductor の起こしには出さない
    for (const lease of (leasesOut.items ?? []).filter(
      (l) =>
        l.external_ref?.organizer !== true && (capsForRunner || !l.external_ref?.runner_request_id),
    ))
      await pollWorker(ctx, lease, kindById.get(lease.agent_id), deps.getExecStatus, watch);
  }
}
