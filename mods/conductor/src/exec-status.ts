import type { AutoPermissionApproval } from "@quartetto/core/pure/permission-approval";
import { type LeaseWithContext, adapterKindOf } from "@quartetto/core/pure/worker";
import { createAdapter } from "./adapters/registry.js";
import type { Caps } from "./caps.js";
import { adoptReportedBranch } from "./exec-branches.js";
import { adapterFor, fetchLeaseContext } from "./exec-context.js";
import { noteSent, noteSentAndPostWorking } from "./lease-motion.js";
import { recordReportSeen, staleObservation } from "./report-seen.js";
import { workerLease } from "./runner-client.js";
import { acceptanceRefsFrom } from "./search-guard.js";
import { state } from "./state.js";
import {
  enqueueInstruction,
  hasPending,
  runnerStatus,
  submitInstruction,
  supportsInstructions,
} from "./worker-instructions.js";
import { observeRun, recordWorkerOutputs } from "./worker-runtime.js";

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

/** lease が返却済みか。Hub の lease に status が無い (古い形) ときは生きているとみなす */
export function isReleased(ctx: LeaseWithContext): boolean {
  return (ctx.lease as { status?: string }).status === "released";
}

export async function observeWorker(
  caps: Caps,
  hubUrl: string,
  id: string,
  mode: "manual" | "poll",
  knownLease?: LeaseWithContext["lease"],
) {
  const observed_epoch = state.leaseEpoch[id] ?? 0;
  const observed_at = Date.now();
  const ctx = await fetchLeaseContext(caps.fetch, hubUrl, id, undefined, knownLease);
  const adapter =
    mode === "manual" ? adapterFor(caps, ctx) : createAdapter(caps, adapterKindOf(ctx));
  if (isReleased(ctx)) delete state.acceptanceRefs[id];
  if (!adapter || (mode === "poll" && isReleased(ctx))) return null;
  const run = await observeRun(caps, hubUrl, ctx, adapter, {
    // 照会や CI を待つ間に次の指示が届くため、古い報告を登録する前に再確認する
    stale: (raw) => staleObservation(id, { ...raw, observed_epoch, observed_at }),
    onDispatch: noteSentAndPostWorking,
  });
  if (!run) return null;
  if (run.instruction || (run.waiting && run.status.state === "finished")) {
    if (mode === "poll") return null;
    return {
      ctx,
      status: { state: "working" as const, note: "追加指示の送信状況を確認しています" },
    };
  }
  const { stale } = run;
  const status = { ...run.status, observed_epoch, observed_at };
  // 検収の git 操作を探しに数えないため、active な lease の報告のコミットと QT-BRANCH を控える
  if (!isReleased(ctx)) {
    state.acceptanceRefs[id] = acceptanceRefsFrom(
      ctx.lease.external_ref?.brief_branch,
      "report" in status ? status.report : undefined,
    );
  }
  // 定期監視は起床側で記録し、手動の確認だけはここで見た時刻を確定する
  if (mode === "manual" && !isReleased(ctx))
    await recordReportSeen(caps.fetch, hubUrl, ctx.lease, status).catch(() => false);
  if (stale()) return null;
  await adoptReportedBranch(caps, hubUrl, ctx, status);
  await recordWorkerOutputs(caps, hubUrl, ctx, status, stale);
  return stale() ? null : { ctx, status };
}

/** WK-03 用: 起床ループからアダプターの status を引く */
export async function execStatusForLease(
  caps: Caps,
  hubUrl: string,
  lease: { id: string; external_ref?: { runner_request_id?: unknown } | null },
) {
  if (lease.external_ref?.runner_request_id)
    return runnerStatus(caps.fetch, hubUrl, await workerLease(caps.fetch, hubUrl, lease.id));
  return (await observeWorker(caps, hubUrl, lease.id, "poll"))?.status ?? null;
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
  const current = await workerLease(caps.fetch, hubUrl, lease.id);
  if (hasPending(current)) return;
  if (current.external_ref?.runner_request_id) {
    await enqueueInstruction(caps.fetch, hubUrl, current, text);
    return;
  }
  const ctx = await fetchLeaseContext(caps.fetch, hubUrl, lease.id, undefined, current);
  await adapterFor(caps, ctx).send(ctx, text);
  noteSent(lease.id, new Date(), { stage: false });
}

export async function execSendForLease(
  caps: Caps,
  hubUrl: string,
  lease: { id: string },
  text: string,
): Promise<void> {
  const current = await workerLease(caps.fetch, hubUrl, lease.id);
  if (current.external_ref?.runner_request_id) {
    if (!hasPending(current)) await enqueueInstruction(caps.fetch, hubUrl, current, text);
    return;
  }
  const ctx = await fetchLeaseContext(caps.fetch, hubUrl, lease.id, undefined, current);
  const adapter = adapterFor(caps, ctx);
  if (supportsInstructions(ctx.lease)) {
    if (hasPending(ctx.lease)) return;
    await submitInstruction(caps, hubUrl, ctx, adapter, text, undefined, noteSentAndPostWorking);
    return;
  }
  await adapter.send(ctx, text);
  await noteSentAndPostWorking(caps.fetch, hubUrl, ctx.lease);
}

/**
 * 見張り用: 自動で押してよい表に合う承認だけを、Conductor を起こさずに押す。
 * 対応しないエージェント・押せなかったときは例外にし、呼び出し側 (wake) が
 * いまどおり Conductor の起こしに出す。Hub への記録は wake が1件書くので、
 * ここでは worker.status を重ねて書かない
 */
export async function execApproveAutoForLease(
  caps: Caps,
  hubUrl: string,
  lease: { id: string },
  approval: AutoPermissionApproval,
): Promise<{ chat_title: string | null; card_kind?: string; button?: string }> {
  const ctx = await fetchLeaseContext(caps.fetch, hubUrl, lease.id);
  const adapter = adapterFor(caps, ctx);
  if (!adapter.approveAuto) {
    throw new Error(`agent kind ${ctx.worker.kind} は自動承認に対応していません`);
  }
  return adapter.approveAuto(ctx, approval);
}
