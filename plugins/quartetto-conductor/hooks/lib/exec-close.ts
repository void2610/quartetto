import type { Caps } from "./caps.js";
import { type Obj, adapterFor, fetchLeaseContext } from "./exec-context.js";
import { reportedFinished } from "./exec-status.js";
import { HubRequestError, hubPost } from "./hub-client.js";
import { controlRunner, workerLease } from "./runner-client.js";
import { checkWorkerClose, finishWorker } from "./worker-runtime.js";

/** 動いている Worker を止めて lease を返す */
export async function execCancelLease(caps: Caps, hubUrl: string, leaseId: string): Promise<Obj> {
  const current = await workerLease(caps.fetch, hubUrl, leaseId);
  if (current.external_ref?.runner_request_id)
    return controlRunner(caps.fetch, hubUrl, current, { action: "cancel" });
  const ctx = await fetchLeaseContext(caps.fetch, hubUrl, leaseId, undefined, current);
  const cleanup = await finishWorker(caps, hubUrl, ctx, adapterFor(caps, ctx), "cancel");
  const lease = (await hubPost(caps.fetch, hubUrl, `/v1/leases/${leaseId}/release`, {
    reason: "cancelled",
  })) as Obj;
  return { ok: true, lease, cleanup };
}

/** 終わった Worker の lease を、閉じる前の確かめと後片付けを通して返す */
export async function execCloseLease(caps: Caps, hubUrl: string, leaseId: string): Promise<Obj> {
  const current = await workerLease(caps.fetch, hubUrl, leaseId);
  if (current.external_ref?.runner_request_id)
    return controlRunner(caps.fetch, hubUrl, current, { action: "close" });
  const ctx = await fetchLeaseContext(caps.fetch, hubUrl, leaseId, undefined, current);
  const refusal = await checkWorkerClose(caps, hubUrl, ctx);
  if (refusal) throw new HubRequestError(409, refusal.code, refusal.reason);
  // 済んだ報告の無いまま閉じたら、タスクを完了にせず中断にする (docs/design/task-state.md)
  const reason = (await reportedFinished(caps, ctx)) ? "closed" : "stopped";
  const cleanup = await finishWorker(caps, hubUrl, ctx, adapterFor(caps, ctx), "close");
  const lease = (await hubPost(caps.fetch, hubUrl, `/v1/leases/${leaseId}/release`, {
    reason,
  })) as Obj;
  return { ok: true, lease, cleanup, reason };
}
