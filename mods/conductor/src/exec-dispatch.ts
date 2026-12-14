import { buildBrief } from "@quartetto/core/pure/brief";
import { CLAUDE_USAGE_POOL_ID } from "@quartetto/core/pure/usage";
import {
  type LeaseWithContext,
  WORK_KINDS,
  requireBranchPolicy,
  workerModelFor,
} from "@quartetto/core/pure/worker";
import { WORKER_PROFILES } from "@quartetto/core/pure/worker-profile";
import type { Caps, HubFetch } from "./caps.js";
import { briefBranchFor, briefConstraintsFor } from "./exec-branches.js";
import { type Obj, adapterFor, fetchLeaseContext } from "./exec-context.js";
import { HubRequestError, hubGet, hubPatch, hubPost } from "./hub-client.js";
import { humanOriginRefusal } from "./human-origin.js";
import { LIFECYCLE_STEPS } from "./lifecycle-steps.js";
import { type PrepareNote, runBrief, runCleanup, runPrepare } from "./lifecycle.js";
import { isOrganizerLease } from "./organizer-lease.js";

/** 調べ物の閉じの確かめ (research-follow-up) が読めるよう、lease に作業の種類を残す */
function workKindOf(input: Record<string, unknown>): string {
  return WORK_KINDS.includes(input.work_kind as (typeof WORK_KINDS)[number])
    ? String(input.work_kind)
    : "code";
}

async function taskForDispatch(fetch: HubFetch, hubUrl: string, projectId: string, input: Obj) {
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
    const task = (await hubPost(fetch, hubUrl, "/v1/tasks", {
      project_id: projectId,
      title,
      data: { goal: input.goal, acceptance: input.acceptance ?? [] },
    })) as Obj;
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
) {
  const lease = (await hubPost(fetch, hubUrl, "/v1/leases", {
    project_id: projectId,
    task_id: taskId,
    ...selection,
    ...(typeof hostId === "string" && hostId ? { host_id: hostId } : {}),
    requires: input.requires,
  })) as Obj;
  return lease;
}

async function dispatchBrief(
  caps: Caps,
  hubUrl: string,
  ctx: LeaseWithContext,
  input: Obj,
  taskId: string,
  prepared: { brief: string[]; notes: PrepareNote[] } = {
    brief: [],
    notes: [],
  },
) {
  const lease = ctx.lease;
  const organizer = isOrganizerLease(ctx);
  // 整理役はコミットも PR も無いので、ブランチは base のまま、QT-PR は none にする
  const { branch, pr } = organizer
    ? {
        branch: requireBranchPolicy(ctx.project.config, ctx.project.id).base,
        pr: "none" as const,
      }
    : await briefBranchFor(caps, hubUrl, ctx.project, input, taskId, String(lease.id));
  const briefed = await runBrief(LIFECYCLE_STEPS, caps, ctx, { hubUrl });
  const notes = [...prepared.notes, ...briefed.notes];
  const prepareOut = notes.length > 0 ? { prepare: notes } : {};
  const brief = buildBrief({
    lease_id: String(lease.id),
    task_id: taskId,
    branch,
    pr,
    goal: String(input.goal),
    acceptance: (input.acceptance as string[]) ?? [],
    constraints: organizer
      ? ((input.constraints as string[] | undefined) ?? [])
      : briefConstraintsFor(input),
    replaceDefaultConstraints: organizer,
    deliverableOptional: organizer,
    extra:
      [input.extra as string | undefined, ...prepared.brief, ...briefed.brief]
        .filter(Boolean)
        .join("\n\n") || undefined,
  });
  return {
    brief,
    prepareOut,
    ref: {
      brief_branch: branch,
      brief_pr: pr,
      work_kind: workKindOf(input),
      ...(organizer ? { organizer: true } : {}),
    },
  };
}

async function releaseFailure(
  fetch: HubFetch,
  hubUrl: string,
  lease: Obj,
  code: string,
  reason: string,
) {
  const released = await hubPost(fetch, hubUrl, `/v1/leases/${String(lease.id)}/release`, {
    reason: `${code}: ${reason.slice(0, 200)}`,
  }).catch(() => null);
  return released ?? lease;
}

async function saveRef(fetch: HubFetch, hubUrl: string, lease: Obj, ref: Obj) {
  return (await hubPatch(fetch, hubUrl, `/v1/leases/${String(lease.id)}`, {
    external_ref_patch: ref,
  })) as Obj;
}

export async function execStart(caps: Caps, hubUrl: string, input: Obj): Promise<Obj> {
  const fetch = caps.fetch;
  const projectId = String(input.project_id);
  const taskId = await taskForDispatch(fetch, hubUrl, projectId, input);
  const lease = await acquireLease(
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
  );
  let ctx: LeaseWithContext;
  try {
    ctx = await fetchLeaseContext(fetch, hubUrl, String(lease.id));
  } catch (err) {
    await releaseFailure(fetch, hubUrl, lease, "start_failed", String(err));
    throw err;
  }
  if (isOrganizerLease(ctx)) {
    // 開始の途中でも Console と Conductor の起こしに出ないよう、先に印を Hub に残す
    try {
      await saveRef(fetch, hubUrl, lease, { organizer: true });
      ctx.lease.external_ref = { ...(ctx.lease.external_ref ?? {}), organizer: true };
    } catch (err) {
      await releaseFailure(fetch, hubUrl, lease, "start_failed", String(err));
      throw err;
    }
  }
  const prepared = await runPrepare(LIFECYCLE_STEPS, caps, ctx, { hubUrl });
  const refusal = prepared.refusal;
  if (refusal) {
    const released = await releaseFailure(fetch, hubUrl, lease, refusal.code, refusal.reason);
    return {
      lease: released,
      error: refusal.reason,
      code: refusal.code,
      ...(prepared.notes.length ? { prepare: prepared.notes } : {}),
    };
  }
  // FIX-22 (9.1): 作業ブランチは Conductor が決めて QT-BRANCH で渡す。省略時は task ごとの既定名
  // FIX-26 (PJ-05): branch_policy が direct のプロジェクトでは QT-BRANCH は base で QT-PR は none
  // branch_policy の無いプロジェクトは補わずに止める。取った lease は返してから誤りにする
  let dispatch: Awaited<ReturnType<typeof dispatchBrief>>;
  try {
    dispatch = await dispatchBrief(caps, hubUrl, ctx, input, taskId, prepared);
  } catch (err) {
    await runCleanup(LIFECYCLE_STEPS, caps, ctx, "start_failed", { hubUrl });
    await releaseFailure(fetch, hubUrl, lease, "config_missing", String((err as Error).message));
    throw err;
  }
  const { brief, ref, prepareOut } = dispatch;
  try {
    const adapter = adapterFor(caps, ctx);
    const policy = WORKER_PROFILES[adapter.kind].model;
    const model =
      policy === "api" || policy === "work_kind"
        ? workerModelFor(input.work_kind as string | undefined, input.model as string | undefined)
        : undefined;
    const { external_ref } = await adapter.start(ctx, brief, { model });
    // EX-05 の照合用に QT-BRANCH と QT-PR を lease の external_ref へ控える
    // 準備の段が控えた値 (別の作業フォルダなど) も残し、閉じるときの片付けが読めるようにする
    const refWithBranch = {
      ...(ctx.lease.external_ref ?? {}),
      ...(model ? { model } : {}),
      ...external_ref,
      ...ref,
      ...(input.claude_reason ? { claude_reason: String(input.claude_reason) } : {}),
    };
    const updated = await saveRef(fetch, hubUrl, lease, refWithBranch);
    return { lease: updated, external_ref: refWithBranch, ...prepareOut };
  } catch (err) {
    // FIX-64: 起動に失敗した lease を残すと返す手段が無くエージェントを塞ぐので、アダプターが戻した後に返却する
    const message = err instanceof Error ? err.message : String(err);
    const cleanup = await runCleanup(LIFECYCLE_STEPS, caps, ctx, "start_failed", { hubUrl });
    const released = await releaseFailure(fetch, hubUrl, lease, "start_failed", message);
    return {
      lease: released,
      error: message,
      // 9.3: 作業フォルダが汚れていて起動しなかったときは needs_input と分かるようにする
      ...(err instanceof HubRequestError ? { code: err.code } : {}),
      ...(cleanup.length > 0 ? { cleanup } : {}),
      ...prepareOut,
    };
  }
}

/**
 * worker-reuse (docs/design/worker-reuse.md の3節): 終わった Worker を閉じずに、
 * 同じプロジェクトの次のタスクを同じセッションへ渡す。
 * lease はタスクごとに取り直す (タスク1件に lease 1つ、の見え方を保つ)。
 * Unity の枠は確認しない: 新しい Unity は開かず、その Worker の Unity はすでに枠の中で数えられている。
 */
export async function execAssign(caps: Caps, hubUrl: string, input: Obj): Promise<Obj> {
  const fetch = caps.fetch;
  const fromLeaseId = String(input.from_lease_id);
  const oldCtx = await fetchLeaseContext(fetch, hubUrl, fromLeaseId);
  // 使い回しは同じプロジェクト・同じエージェントの次のタスク専用。別の指定は仕組みとして弾く
  if (
    typeof input.project_id === "string" &&
    input.project_id &&
    input.project_id !== String(oldCtx.lease.project_id ?? oldCtx.project.id)
  ) {
    return {
      error: {
        code: "validation_failed",
        message:
          "qt_exec_assign は同じプロジェクトの次のタスク専用です (project_id が旧 lease と違います)",
      },
    };
  }
  const wantedAgent = typeof input.agent_id === "string" && input.agent_id ? input.agent_id : null;
  if (wantedAgent && wantedAgent !== String(oldCtx.lease.agent_id)) {
    return {
      error: {
        code: "validation_failed",
        message:
          "qt_exec_assign は同じエージェントの Worker 専用です (agent_id が旧 lease と違います)",
      },
    };
  }
  if (
    typeof input.provider_id === "string" &&
    input.provider_id &&
    input.provider_id !== String(oldCtx.lease.provider_id ?? "")
  ) {
    return {
      error: {
        code: "validation_failed",
        message:
          "qt_exec_assign は同じ提供先の Worker 専用です (provider_id が旧 lease と違います)",
      },
    };
  }
  // Muse はサブチャットを分けても文脈の大部分を共有するので、作業ごとに新しいサブチャットを使い、使い回さない
  const adapter = adapterFor(caps, oldCtx);
  if (!WORKER_PROFILES[adapter.kind].reuse) {
    return {
      error: {
        code: "validation_failed",
        message: `${adapter.kind} はタスクごとに分けます。次のタスクは qt_exec_start で新しい Worker に渡してください`,
      },
    };
  }
  const projectId = String(oldCtx.project.id);
  const agentId = String(oldCtx.lease.agent_id);
  const taskId = await taskForDispatch(fetch, hubUrl, projectId, input);
  // branch_policy の無いプロジェクトは、旧 lease を返す前に補わずに止める
  requireBranchPolicy(oldCtx.project.config, oldCtx.project.id);
  const model = adapter.modelForAssignment?.(
    oldCtx,
    workerModelFor(input.work_kind as string | undefined, input.model as string | undefined),
  );
  // 再利用では新規起動の判定を行わないため、前のタスクの判定を引き継がない
  const { workload_check: _previousCheck, ...carriedRef } = oldCtx.lease.external_ref ?? {};
  // 先に旧 lease を返さないと、同じフォルダに Worker は1つという Hub の制約に新しい lease が引っかかる
  await hubPost(fetch, hubUrl, `/v1/leases/${fromLeaseId}/release`, { reason: "reassigned" });
  // 同じ Worker は同じ台で続ける
  const hostId = typeof oldCtx.lease.host_id === "string" ? oldCtx.lease.host_id : null;
  const lease = await acquireLease(
    fetch,
    hubUrl,
    input,
    projectId,
    taskId,
    {
      agent_id: agentId,
      ...(typeof oldCtx.lease.provider_id === "string"
        ? { provider_id: oldCtx.lease.provider_id }
        : {}),
    },
    hostId,
  );
  try {
    // 指示書の段は新しいタスクを見る。タスクを読めなければ旧タスクの文を載せないよう、タスク無しで走らせる
    const briefCtx: LeaseWithContext = {
      ...oldCtx,
      lease: lease as LeaseWithContext["lease"],
      task: undefined,
    };
    const newTask = await hubGet(fetch, hubUrl, `/v1/tasks/${taskId}`).catch(() => null);
    if (newTask) briefCtx.task = newTask as LeaseWithContext["task"];
    const { brief, ref, prepareOut } = await dispatchBrief(caps, hubUrl, briefCtx, input, taskId);
    // 旧セッションへの手がかりと、引き継ぎの出どころを新しい lease に残す
    const refWithCarry: Obj = {
      ...carriedRef,
      ...ref,
      ...(model ? { model } : {}),
      assigned_from_lease_id: fromLeaseId,
    };
    const patched = await saveRef(fetch, hubUrl, lease, refWithCarry);
    const newCtx = await fetchLeaseContext(fetch, hubUrl, String(lease.id));
    // external_ref は Hub 側の浅いマージ済みのものを使う (fetch し直した文脈が正)
    newCtx.lease.external_ref = (patched.external_ref as Obj | undefined) ??
      newCtx.lease.external_ref ?? { ...refWithCarry };
    let assignedRef: Obj = { ...refWithCarry };
    if (adapter.assign) {
      const { external_ref } = await adapter.assign(newCtx, brief, { model });
      assignedRef = { ...refWithCarry, ...external_ref };
    } else {
      // assign の無いアダプターは send が続きの指示になる (cli 系の followup、muse の返信)
      await adapter.send(newCtx, brief);
    }
    const updated = await saveRef(fetch, hubUrl, lease, assignedRef);
    return {
      lease: updated,
      external_ref: assignedRef,
      assigned_from_lease_id: fromLeaseId,
      ...prepareOut,
    };
  } catch (err) {
    // 渡せなかった lease を残すとエージェントを塞ぐので返却する (start の起動失敗と同じ扱い)
    const message = err instanceof Error ? err.message : String(err);
    const released = await releaseFailure(fetch, hubUrl, lease, "assign_failed", message);
    return {
      lease: released,
      error: message,
      ...(err instanceof HubRequestError ? { code: err.code } : {}),
    };
  }
}
