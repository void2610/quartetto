import type { Caps } from "./caps.js";
import { HubRequestError, hubGet } from "./hub-client.js";

import {
  type OriginTaskView,
  SELF_STARTABLE_PROJECTS,
  humanMessageIdsOf,
  originMessage,
} from "@quartetto/core/pure/human-origin";
export { SELF_STARTABLE_PROJECTS, humanMessageIdsOf };

/**
 * quartetto 以外のプロジェクトで Worker を付けるとき、タスクが Hub にある人間の発言に結びつくかを確かめる。
 * 結びつかなければ断る理由を返す
 */
export async function humanOriginRefusal(
  fetch: Caps["fetch"],
  hubUrl: string,
  projectId: string,
  taskId: string | null,
): Promise<string | null> {
  const autonomous = SELF_STARTABLE_PROJECTS.includes(projectId);
  const refusal = originMessage(projectId);
  if (!taskId) return autonomous ? null : refusal;
  const task = (await hubGet(fetch, hubUrl, `/v1/tasks/${taskId}`)) as OriginTaskView & {
    worker_start?: { allowed: boolean; code?: string; message?: string };
    project_id?: string | null;
  };
  if (task.worker_start) {
    if (task.project_id !== projectId)
      throw new HubRequestError(409, "stale_base", "対象のタスクは別のプロジェクトです");
    if (task.worker_start.allowed) return null;
    if (task.worker_start.code === "stale_base")
      throw new HubRequestError(
        409,
        "stale_base",
        task.worker_start.message ?? "タスクを割り当てられません",
      );
    return task.worker_start.message ?? refusal;
  }
  if (autonomous) return null;
  // 旧 Hub と段階的に切り替えられるよう、判定のない応答だけ個別に確かめる。
  for (const id of humanMessageIdsOf(task)) {
    try {
      await hubGet(fetch, hubUrl, `/v1/console/messages/${id}`);
      return null;
    } catch (err) {
      if (!(err instanceof HubRequestError && err.status === 404)) throw err;
    }
  }
  return refusal;
}
