// 取り消されたタスクの lease を閉じる。取り消しの入口 (qt_task_update・Console) を問わず、見回りで拾う
import type { Caps } from "./caps.js";
import { adapterFor, fetchLeaseContext } from "./exec-tools.js";
import { hubGet, hubPost } from "./hub-client.js";
import { LIFECYCLE_STEPS } from "./lifecycle-steps.js";
import { runCleanup } from "./lifecycle.js";

export interface CancelledLeaseClosed {
  leaseId: string;
  taskId: string;
  ok: boolean;
  note: string;
}

/** active な lease のうち、タスクが取り消されたものを、段の片付け → アダプターの close → 返却で閉じる */
export async function closeCancelledTaskLeases(
  caps: Caps,
  hubUrl: string,
): Promise<CancelledLeaseClosed[]> {
  const out = (await hubGet(caps.fetch, hubUrl, "/v1/leases", { status: "active" }).catch(
    () => null,
  )) as { items?: { id: string; task_id?: string | null }[] } | null;
  const status = new Map<string, string | null>();
  const closed: CancelledLeaseClosed[] = [];
  for (const lease of out?.items ?? []) {
    const taskId = lease.task_id;
    if (!taskId) continue;
    if (!status.has(taskId)) {
      const task = (await hubGet(caps.fetch, hubUrl, `/v1/tasks/${taskId}`).catch(() => null)) as {
        status?: string;
      } | null;
      status.set(taskId, task?.status ?? null);
    }
    if (status.get(taskId) !== "cancelled") continue;
    try {
      const ctx = await fetchLeaseContext(caps.fetch, hubUrl, lease.id);
      const cleanup = await runCleanup(LIFECYCLE_STEPS, caps, ctx, "cancelled", { hubUrl });
      await adapterFor(caps, ctx).close(ctx);
      await hubPost(caps.fetch, hubUrl, `/v1/leases/${lease.id}/release`, {
        reason: "task_cancelled",
      });
      const failed = cleanup.filter((c) => !c.ok).map((c) => c.step);
      closed.push({
        leaseId: lease.id,
        taskId,
        ok: true,
        note: failed.length ? `片付けに失敗した段: ${failed.join("、")}` : "",
      });
    } catch (err) {
      closed.push({
        leaseId: lease.id,
        taskId,
        ok: false,
        note: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return closed;
}
