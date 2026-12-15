import type { Caps } from "./caps.js";
import { type Obj, adapterFor, fetchLeaseContext } from "./exec-context.js";
import { reportedFinished } from "./exec-status.js";
import { HubRequestError, hubPost } from "./hub-client.js";
import { LIFECYCLE_STEPS } from "./lifecycle-steps.js";
import { runCleanup, runCloseChecks } from "./lifecycle.js";
// lease を閉じる・取り消す。qt_exec_close / qt_exec_cancel と、整理役の見回りが同じ段を通る
import { sealInstructions } from "./worker-instructions.js";

/** 動いている Worker を止めて lease を返す */
export async function execCancelLease(caps: Caps, hubUrl: string, leaseId: string): Promise<Obj> {
  const ctx = await fetchLeaseContext(caps.fetch, hubUrl, leaseId);
  await sealInstructions(caps.fetch, hubUrl, ctx.lease, true);
  // 動いている Worker を先に止める。周りを先に片付けると、Worker が Unity などを開き直しうる
  await adapterFor(caps, ctx).cancel(ctx);
  const cleanup = await runCleanup(LIFECYCLE_STEPS, caps, ctx, "cancelled", { hubUrl });
  const lease = (await hubPost(caps.fetch, hubUrl, `/v1/leases/${leaseId}/release`, {
    reason: "cancelled",
  })) as Obj;
  return { ok: true, lease, cleanup };
}

/** 終わった Worker の lease を、閉じる前の確かめと後片付けを通して返す */
export async function execCloseLease(caps: Caps, hubUrl: string, leaseId: string): Promise<Obj> {
  const ctx = await fetchLeaseContext(caps.fetch, hubUrl, leaseId);
  const refusal = await runCloseChecks(LIFECYCLE_STEPS, caps, ctx, { hubUrl });
  if (refusal) throw new HubRequestError(409, refusal.code, refusal.reason);
  // 済んだ報告の無いまま閉じたら、タスクを完了にせず中断にする (docs/design/task-state.md)
  const reason = (await reportedFinished(caps, ctx)) ? "closed" : "stopped";
  await sealInstructions(caps.fetch, hubUrl, ctx.lease);
  // 作業フォルダを base に戻す (adapter.close) 前に Unity などを閉じ、開いたままのエディターに切り替えを読ませない
  const cleanup = await runCleanup(LIFECYCLE_STEPS, caps, ctx, "closed", { hubUrl });
  await adapterFor(caps, ctx).close(ctx);
  const lease = (await hubPost(caps.fetch, hubUrl, `/v1/leases/${leaseId}/release`, {
    reason,
  })) as Obj;
  return { ok: true, lease, cleanup, reason };
}
