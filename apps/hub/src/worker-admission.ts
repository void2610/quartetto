import {
  type OriginTaskView,
  SELF_STARTABLE_PROJECTS,
  humanMessageIdsOf,
  originMessage,
} from "@quartetto/core/pure/human-origin";
import { ApiError } from "./errors.js";

export async function hasHumanOrigin(db: D1Database, project: string, origin: OriginTaskView) {
  if (SELF_STARTABLE_PROJECTS.includes(project)) return true;
  const ids = humanMessageIdsOf(origin);
  if (!ids.length) return false;
  return !!(await db
    .prepare(
      "SELECT 1 FROM console_messages WHERE id IN (SELECT value FROM json_each(?)) AND source IN ('console','chat') LIMIT 1",
    )
    .bind(JSON.stringify(ids))
    .first());
}

export async function workerAdmission(
  db: D1Database,
  project: string | null,
  task: { project_id: string | null; status: string; notes: string; data: Record<string, unknown> },
  symptoms: OriginTaskView["symptoms"],
) {
  if (!project || project !== task.project_id)
    return {
      allowed: false,
      code: "stale_base",
      message: "割り当て先のプロジェクトが一致しません",
    } as const;
  if (task.status === "done" || task.status === "cancelled")
    return {
      allowed: false,
      code: "stale_base",
      message: "終了済みのタスクには割り当てできません",
    } as const;
  if (!(await hasHumanOrigin(db, project, { ...task, symptoms })))
    return { allowed: false, code: "not_asked_by_human", message: originMessage(project) } as const;
  return { allowed: true } as const;
}

export async function assertWorkerAdmission(...args: Parameters<typeof workerAdmission>) {
  const decision = await workerAdmission(...args);
  if (!decision.allowed) throw new ApiError(decision.code, decision.message);
}
