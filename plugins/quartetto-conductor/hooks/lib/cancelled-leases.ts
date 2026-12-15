// 取り消されたタスクの lease を閉じる。取り消しの入口 (qt_task_update・Console) を問わず、見回りで拾う
import type { Caps } from "./caps.js";
import { adapterFor, fetchLeaseContext } from "./exec-tools.js";
import { hubGet, hubPost } from "./hub-client.js";
import { LIFECYCLE_STEPS } from "./lifecycle-steps.js";
import { runCleanup } from "./lifecycle.js";
import { state } from "./state.js";

export const CANCELLED_LEASES_EVERY_MS = 10 * 60_000;
/** 取り消しは updated_at を進めるので、新しい順の先頭だけで開いたままの lease のタスクは拾える */
const CANCELLED_TASKS_LIMIT = "200";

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
  now: number = Date.now(),
): Promise<CancelledLeaseClosed[]> {
  // lease ごとにタスクを引くと2分ごとに lease の数×数十行を読むので、10分おきに一覧2本で済ませる
  if (state.cancelledLeasesAt && now - state.cancelledLeasesAt < CANCELLED_LEASES_EVERY_MS)
    return [];
  state.cancelledLeasesAt = now;
  const [leasesOut, tasksOut] = await Promise.all([
    hubGet(caps.fetch, hubUrl, "/v1/leases", { status: "active" }).catch(() => null),
    hubGet(caps.fetch, hubUrl, "/v1/tasks", {
      status: "cancelled",
      limit: CANCELLED_TASKS_LIMIT,
    }).catch(() => null),
  ]);
  const leases = (
    leasesOut as {
      items?: {
        id: string;
        task_id?: string | null;
        external_ref?: { runner_request_id?: string };
      }[];
    } | null
  )?.items;
  const cancelled = new Set(
    ((tasksOut as { items?: { id: string }[] } | null)?.items ?? []).map((t) => t.id),
  );
  const closed: CancelledLeaseClosed[] = [];
  for (const lease of leases ?? []) {
    const taskId = lease.task_id;
    if (lease.external_ref?.runner_request_id || !taskId || !cancelled.has(taskId)) continue;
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
