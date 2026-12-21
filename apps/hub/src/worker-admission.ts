import { ApiError } from "./errors.js";

// Manual capacity reservations cannot start a Worker. MCP checks the project,
// identity and task version again when submitting and claiming actual work.
export function assertWorkerAdmission(
  project: string,
  task: { project_id: string | null; status: string },
) {
  if (!project || project !== task.project_id)
    throw new ApiError("stale_base", "割り当て先のプロジェクトが一致しません");
  if (task.status === "done" || task.status === "cancelled")
    throw new ApiError("stale_base", "終了済みのタスクには割り当てできません");
}
