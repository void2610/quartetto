import { CLAUDE_USAGE_POOL_ID } from "@quartetto/core/pure/usage";
import { runnerProfile } from "@quartetto/core/pure/worker-target";
import type { Caps, HubFetch } from "./caps.js";
import type { Obj } from "./exec-context.js";
import { HubRequestError, hubPost } from "./hub-client.js";
import { humanOriginRefusal } from "./human-origin.js";
import { runnerStart } from "./worker-instructions.js";

import { queuedWorker, workerBrief, workerLease } from "./runner-client.js";

async function taskForDispatch(
  fetch: HubFetch,
  hubUrl: string,
  projectId: string,
  input: Obj,
  toolUseId?: string,
) {
  // FIX-08: task_id が無い場合は goal からタスクを自動で作る
  let taskId = typeof input.task_id === "string" && input.task_id ? input.task_id : null;
  const notAsked = await humanOriginRefusal(fetch, hubUrl, projectId, taskId);
  if (notAsked) throw new HubRequestError(409, "not_asked_by_human", notAsked);
  if (!taskId) {
    const title =
      String(input.goal ?? "")
        .split("\n")[0]
        ?.trim()
        .slice(0, 80) || "タスク";
    const task = (await hubPost(
      fetch,
      hubUrl,
      "/v1/tasks",
      {
        project_id: projectId,
        title,
        data: { goal: input.goal, acceptance: input.acceptance ?? [] },
      },
      toolUseId ? `task-${toolUseId}` : undefined,
    )) as Obj;
    taskId = String(task.id);
  }
  return taskId;
}

async function acquireLease(
  fetch: HubFetch,
  hubUrl: string,
  input: Obj,
  projectId: string,
  taskId: string,
  selection: Obj,
  hostId: unknown,
  toolUseId?: string,
) {
  const lease = (await hubPost(
    fetch,
    hubUrl,
    "/v1/starts/dispatch",
    {
      project_id: projectId,
      task_id: taskId,
      ...selection,
      ...(typeof hostId === "string" && hostId ? { host_id: hostId } : {}),
      requires: input.requires,
      start: workerBrief(input),
    },
    toolUseId ? `dispatch-${toolUseId}` : undefined,
  )) as Obj;
  const queued = queuedWorker(lease);
  if (queued) return queued;
  throw new HubRequestError(409, "lease_owner", "起動依頼の所有者を確認できません");
}

export async function execStart(
  caps: Caps,
  hubUrl: string,
  input: Obj,
  toolUseId?: string,
): Promise<Obj> {
  const fetch = caps.fetch;
  const projectId = String(input.project_id);
  const taskId = await taskForDispatch(fetch, hubUrl, projectId, input, toolUseId);
  return acquireLease(
    fetch,
    hubUrl,
    input,
    projectId,
    taskId,
    {
      ...(typeof input.agent_id === "string" && input.agent_id ? { agent_id: input.agent_id } : {}),
      ...(!input.agent_id && !input.provider_id
        ? {
            exclude_pool_id: CLAUDE_USAGE_POOL_ID,
            ...(input.parallel === true ? { parallel: true } : {}),
          }
        : {}),
      ...(typeof input.provider_id === "string" && input.provider_id
        ? { provider_id: input.provider_id }
        : {}),
    },
    input.host_id,
    toolUseId,
  );
}

export async function execAssign(
  caps: Caps,
  hubUrl: string,
  input: Obj,
  toolUseId?: string,
): Promise<Obj> {
  const fetch = caps.fetch;
  const old = await workerLease(fetch, hubUrl, String(input.from_lease_id));
  if (
    typeof old.project_id !== "string" ||
    typeof old.agent_id !== "string" ||
    (input.project_id && input.project_id !== old.project_id) ||
    (input.agent_id && input.agent_id !== old.agent_id) ||
    (input.provider_id && input.provider_id !== old.provider_id) ||
    (input.host_id && input.host_id !== old.host_id) ||
    (input.task_id && input.task_id === old.task_id)
  )
    throw new HubRequestError(
      400,
      "validation_failed",
      "同じプロジェクト・担当・提供先・ホストの別タスクにだけ引き継げます",
    );
  if (!old.external_ref?.runner_request_id)
    throw new HubRequestError(
      409,
      "lease_owner",
      "Runner が所有を確認できない会話です。新しい作業は qt_exec_start を使ってください",
    );
  const previous = await runnerStart(fetch, hubUrl, old);
  if (!runnerProfile(previous.kind)?.reuse || old.external_ref.organizer)
    throw new HubRequestError(
      400,
      "validation_failed",
      "この担当は作業ごとに会話を分けます。qt_exec_start を使ってください",
    );
  if (old.status !== "released" || previous.status !== "finished")
    throw new HubRequestError(409, "stale_base", "Runner が作業を終了してから引き継いでください");
  const taskId = await taskForDispatch(fetch, hubUrl, old.project_id, input, toolUseId);
  const result = await acquireLease(
    fetch,
    hubUrl,
    input,
    old.project_id,
    taskId,
    {
      agent_id: old.agent_id,
      ...(old.provider_id ? { provider_id: old.provider_id } : {}),
    },
    old.host_id,
    toolUseId,
  );
  return { ...result, assigned_from_lease_id: old.id };
}
