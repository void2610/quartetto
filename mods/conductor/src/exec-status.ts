import { type LeaseWithContext, adapterKindOf } from "@quartetto/core/pure/executor";
import type { AutoPermissionApproval } from "@quartetto/core/pure/permission-approval";
import type { Caps } from "./caps.js";
import { linkReportedArtifacts, linkReportedPr } from "./exec-artifacts.js";
import { adoptReportedBranch } from "./exec-branches.js";
import { adapterFor, fetchLeaseContext, noteSentAndPostWorking } from "./exec-context.js";
import { createAdapter } from "./executors/registry.js";
import { noteSent } from "./lease-motion.js";
import { gateFinishedReport } from "./report-ci.js";
import { state } from "./state.js";

/** Worker が済んだと報告したか。見回りで見た状態が finished でなければ、閉じる前にいまの状態を引き直す */
export async function reportedFinished(caps: Caps, ctx: LeaseWithContext): Promise<boolean> {
  if (state.execStatusCache[ctx.lease.id]?.state === "finished") return true;
  const adapter = adapterFor(caps, ctx);
  return settleFinished(() => adapter.status(ctx).catch(() => null), caps.clockSleep);
}

const REPORT_SETTLE_TRIES = 10;

const REPORT_SETTLE_MS = 3000;

// Worker が qt-report を書いてからターンが閉じるまでの数秒に閉じると中断に数えるので、報告が見えている間は閉じるのを待つ
export async function settleFinished(
  read: () => Promise<{ state: string; note?: string } | null>,
  sleep: ((ms: number) => Promise<unknown>) | undefined,
  tries = REPORT_SETTLE_TRIES,
): Promise<boolean> {
  for (let i = 0; ; i++) {
    const now = await read();
    if (now?.state === "finished") return true;
    const reporting = now?.state === "working" && (now.note ?? "").includes("```qt-report");
    if (!reporting || !sleep || i >= tries) return false;
    await sleep(REPORT_SETTLE_MS);
  }
}

/** WK-03 用: 起床ループからアダプターの status を引く */
export async function execStatusForLease(
  caps: Caps,
  hubUrl: string,
  lease: { id: string },
): Promise<{
  state: string;
  questions?: string[];
  note?: string;
  last_activity_at?: string;
  published_artifacts?: { ref: string; title?: string }[];
  stop_visible?: boolean | null;
  busy?: boolean | null;
  panel_status?: string | null;
  panel_state?: "unknown";
  last_message_head?: string | null;
  thread_open_items?: number | null;
  panel_active_last?: string | null;
  observed_epoch?: number;
  observed_at?: number;
} | null> {
  const ctx = await fetchLeaseContext(caps.fetch, hubUrl, lease.id);
  const adapter = createAdapter(caps, adapterKindOf(ctx));
  if (!adapter) return null;
  const observedEpoch = state.leaseEpoch[lease.id] ?? 0;
  const observedAt = Date.now();
  const rawStatus = await adapter.status(ctx);
  // 見回りでも qt_exec_status と同じ受け取りの関門を通す (CI の間は finished にしない)
  const status = await gateFinishedReport(caps, hubUrl, ctx, rawStatus);
  await adoptReportedBranch(caps, hubUrl, ctx, status);
  await linkReportedPr(caps, hubUrl, ctx, status);
  await linkReportedArtifacts(caps, hubUrl, ctx, status);
  return { ...status, observed_epoch: observedEpoch, observed_at: observedAt } as {
    state: string;
    questions?: string[];
    note?: string;
    last_activity_at?: string;
    published_artifacts?: { ref: string; title?: string }[];
    stop_visible?: boolean | null;
    busy?: boolean | null;
    panel_status?: string | null;
    panel_state?: "unknown";
    last_message_head?: string | null;
    thread_open_items?: number | null;
    panel_active_last?: string | null;
    observed_epoch?: number;
    observed_at?: number;
  };
}

/** FIX-11 用: 起床ループから Worker へ文章を送る */
/** 急かしでも作業は止めない (2026-12-12: 長いコマンドの最中を止めてしまった)。
 *  送った文は区切りで読まれる。止めるかどうかは Conductor が決める */
export async function execNudgeForLease(
  caps: Caps,
  hubUrl: string,
  lease: { id: string },
  text: string,
): Promise<void> {
  const ctx = await fetchLeaseContext(caps.fetch, hubUrl, lease.id);
  await adapterFor(caps, ctx).send(ctx, text);
  noteSent(lease.id, new Date(), { stage: false });
}

export async function execSendForLease(
  caps: Caps,
  hubUrl: string,
  lease: { id: string },
  text: string,
): Promise<void> {
  const ctx = await fetchLeaseContext(caps.fetch, hubUrl, lease.id);
  await adapterFor(caps, ctx).send(ctx, text);
  await noteSentAndPostWorking(caps.fetch, hubUrl, ctx.lease);
}

/**
 * 見張り用: 自動で押してよい表に合う承認だけを、Conductor を起こさずに押す。
 * 対応しない実行先・押せなかったときは例外にし、呼び出し側 (wake) が
 * いまどおり Conductor の起こしに出す。Hub への記録は wake が1件書くので、
 * ここでは worker.status を重ねて書かない
 */
export async function execApproveAutoForLease(
  caps: Caps,
  hubUrl: string,
  lease: { id: string },
  approval: AutoPermissionApproval,
): Promise<{ chat_title: string | null }> {
  const ctx = await fetchLeaseContext(caps.fetch, hubUrl, lease.id);
  const adapter = adapterFor(caps, ctx);
  if (!adapter.approveAuto) {
    throw new Error(`executor kind ${ctx.executor.kind} は自動承認に対応していません`);
  }
  return adapter.approveAuto(ctx, approval);
}
