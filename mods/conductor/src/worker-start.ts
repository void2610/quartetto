import { buildBrief } from "@quartetto/core/pure/brief";
import {
  type LeaseWithContext,
  WORK_KINDS,
  requireBranchPolicy,
  workerModelFor,
} from "@quartetto/core/pure/worker";
import { WORKER_PROFILES } from "@quartetto/core/pure/worker-profile";
import type { Caps } from "./caps.js";
import { briefBranchFor, briefConstraintsFor } from "./exec-branches.js";
import { type Obj, adapterFor } from "./exec-context.js";
import { HubRequestError } from "./hub-client.js";
import { LIFECYCLE_STEPS } from "./lifecycle-steps.js";
import { type PrepareNote, runBrief, runCleanup, runPrepare } from "./lifecycle.js";
import { isOrganizerLease } from "./organizer-lease.js";

/** 調べ物の閉じの確かめ (research-follow-up) が読めるよう、lease に作業の種類を残す */
function workKindOf(input: Record<string, unknown>): string {
  return WORK_KINDS.includes(input.work_kind as (typeof WORK_KINDS)[number])
    ? String(input.work_kind)
    : "code";
}

export async function dispatchBrief(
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

export interface StartOwner {
  previousRun?: Obj;
  save(ref: Obj): Promise<Obj>;
  release(code: string, reason: string): Promise<unknown>;
  beforeLaunch?(ref: Obj): Promise<void>;
}

export async function startLeasedWorker(
  caps: Caps,
  hubUrl: string,
  ctx: LeaseWithContext,
  input: Obj,
  taskId: string,
  owner: StartOwner,
): Promise<Obj> {
  let mayBeRunning = false;
  const prepared = await runPrepare(LIFECYCLE_STEPS, caps, ctx, { hubUrl });
  const refusal = prepared.refusal;
  if (refusal) {
    const released = await owner.release(refusal.code, refusal.reason);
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
    await owner.release("config_missing", String((err as Error).message));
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
    const beforeLaunch = owner.beforeLaunch;
    if (owner.previousRun)
      ctx.lease.external_ref = {
        ...ctx.lease.external_ref,
        assigned_from_lease_id: input.from_lease_id,
      };
    const { external_ref } = await adapter.start(ctx, brief, {
      hubUrl,
      model,
      ...(owner.previousRun ? { previousRun: owner.previousRun } : {}),
      ...(beforeLaunch
        ? {
            beforeLaunch: async (launch: Obj) => {
              await beforeLaunch({ ...ctx.lease.external_ref, ...ref, ...launch });
              mayBeRunning = true;
            },
          }
        : {}),
    });
    // EX-05 の照合用に QT-BRANCH と QT-PR を lease の external_ref へ控える
    // 準備の段が控えた値 (別の作業フォルダなど) も残し、閉じるときの片付けが読めるようにする
    const refWithBranch = {
      ...(ctx.lease.external_ref ?? {}),
      ...(model ? { model } : {}),
      ...external_ref,
      ...ref,
      ...(input.claude_reason ? { claude_reason: String(input.claude_reason) } : {}),
    };
    const updated = await owner.save(refWithBranch);
    return { lease: updated, external_ref: refWithBranch, ...prepareOut };
  } catch (err) {
    // 起動命令を渡した後の通信断では、既存プロセスの照合まで作業場所と lease を残す。
    if (mayBeRunning) throw err;
    // FIX-64: 起動に失敗した lease を残すと返す手段が無くエージェントを塞ぐので、アダプターが戻した後に返却する
    const message = err instanceof Error ? err.message : String(err);
    const cleanup = await runCleanup(LIFECYCLE_STEPS, caps, ctx, "start_failed", { hubUrl });
    const released = await owner.release("start_failed", message);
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
