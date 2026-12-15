import { CLAUDE_USAGE_POOL_ID } from "@quartetto/core/pure/usage";
import type { Caps } from "./caps.js";
import { HubRequestError, hubGet } from "./hub-client.js";
import { waitsOutsideConductor } from "./task-waiting.js";
import type { WakeContext } from "./wake-context.js";
import { wq } from "./wake-pending.js";
import { persistWakeQueue } from "./wake-storage.js";

export async function waitForPrimary(caps: Caps, taskId: string, input: Record<string, unknown>) {
  const queue = wq();
  queue.primaryWaits ??= {};
  queue.primaryWaits[taskId] = {
    projectId: String(input.project_id),
    requires: Array.isArray(input.requires) ? input.requires.join(",") : undefined,
    since: Date.now(),
  };
  await persistWakeQueue(caps);
}

export async function checkPrimaryWaits({
  fetch,
  hubUrl,
  add,
}: Pick<WakeContext, "fetch" | "hubUrl" | "add">) {
  const waits = wq().primaryWaits;
  if (!waits) return;
  const plans = new Map<string, Promise<unknown>>();
  await Promise.all(
    Object.entries(waits).map(async ([id, wait]) => {
      const task = (await hubGet(fetch, hubUrl, `/v1/tasks/${id}`).catch((err) => {
        if (err instanceof HubRequestError && err.status === 404 && waits[id] === wait)
          delete waits[id];
        return null;
      })) as { status?: string; data?: { waiting_on?: string | null } } | null;
      if (!task?.status || waits[id] !== wait) return;
      if (
        (task.status !== "open" && task.status !== "interrupted") ||
        waitsOutsideConductor(task)
      ) {
        delete waits[id];
        return;
      }
      const query = {
        project_id: wait.projectId,
        requires: wait.requires,
        exclude_pool_id: CLAUDE_USAGE_POOL_ID,
      };
      const key = JSON.stringify(query);
      let plan = plans.get(key);
      if (!plan) {
        plan = hubGet(fetch, hubUrl, "/v1/candidates", { ...query, runner: "true" }).catch(
          () => null,
        );
        plans.set(key, plan);
      }
      const result = (await plan) as { recommended_agent_id?: string | null } | null;
      if (!result?.recommended_agent_id || waits[id] !== wait) return;
      // 待機中の指示変更や取り消しを反映できるよう、古い指示書を自動で再送しない。
      add({
        kind: "task",
        ref: id,
        action: "primary_ready",
        category: "attention",
        text: `担当の空きを待っていた ${id} に割り当て先があります。最新の指示を確認し、同じ task_id で qt_exec_start を再試行してください。`,
        dedupe: `primary-ready:${id}:${wait.since}`,
        recheck: { check: "task-status", refs: [id], state: task.status },
      });
      delete waits[id];
    }),
  );
}
