import { buildBrief } from "@quartetto/core/pure/brief";
// qt_exec_* (7.4)。lease を取得してアダプターで実行先を操作する。
// TL-03: タスクの状態ラベルは変えない。登録と受け付けは register.ts が行う。
import {
  type BranchPolicy,
  type ExecutorAdapter,
  type LeaseWithContext,
  WORK_KINDS,
  branchPolicyOf,
  workerModelFor,
} from "@quartetto/core/pure/executor";
import { type JsonSchema, validateJsonSchema } from "@quartetto/core/pure/json-schemas";
import type { Caps, HubFetch } from "./caps.js";
import { createAdapter } from "./executors/registry.js";
import { HubRequestError, hubGet, hubPatch, hubPost, hubPut } from "./hub-client.js";
import { toToolResult } from "./tools.js";
import { unitySlotCheck } from "./unity-budget.js";

type Obj = Record<string, unknown>;

async function fetchLeaseContext(
  fetch: HubFetch,
  hubUrl: string,
  leaseId: string,
): Promise<LeaseWithContext> {
  const lease = (await hubGet(fetch, hubUrl, `/v1/leases/${leaseId}`)) as Obj;
  const executor = (await hubGet(
    fetch,
    hubUrl,
    `/v1/executors/${String(lease.executor_id)}`,
  )) as Obj;
  const project = (await hubGet(fetch, hubUrl, `/v1/projects/${String(lease.project_id)}`)) as Obj;
  const ctx: LeaseWithContext = {
    lease: lease as LeaseWithContext["lease"],
    executor: executor as LeaseWithContext["executor"],
    project: project as LeaseWithContext["project"],
  };
  if (typeof lease.task_id === "string") {
    ctx.task = (await hubGet(
      fetch,
      hubUrl,
      `/v1/tasks/${lease.task_id}`,
    )) as LeaseWithContext["task"];
  }
  return ctx;
}

function adapterFor(caps: Caps, ctx: LeaseWithContext): ExecutorAdapter {
  const adapter = createAdapter(caps, ctx.executor.kind);
  if (!adapter)
    throw new HubRequestError(
      0,
      "no_adapter",
      `executor kind ${ctx.executor.kind} のアダプターがありません`,
    );
  return adapter;
}

export interface ExecToolDef {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export const EXEC_TOOLS: ExecToolDef[] = [
  {
    name: "qt_exec_start",
    description:
      "lease を取得し、指示書 (9.1) を組み立てて実行先で Worker を開始する。Worker のモデルは work_kind (code: sonnet / research・docs: opus、既定 code) か明示の model で決まる。アダプターが失敗したら lease とエラーを返す",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string" },
        task_id: { type: "string" },
        executor_id: { type: "string" },
        requires: { type: "array", items: { type: "string" } },
        goal: { type: "string" },
        acceptance: { type: "array", items: { type: "string" } },
        constraints: { type: "array", items: { type: "string" } },
        extra: { type: "string" },
        branch: { type: "string" },
        // 種類で Worker のモデルを選ぶ (code: sonnet / research・docs: opus)。既定は code
        work_kind: { type: "string", enum: WORK_KINDS },
        // 指定すれば work_kind より優先する。別名 (sonnet / opus) で渡す
        model: { type: "string" },
      },
      // task_id は任意 (FIX-08)。無い場合は goal からタスクを自動で作る
      required: ["project_id", "goal", "acceptance"],
    },
  },
  {
    name: "qt_exec_status",
    description:
      "Worker の状態を共通状態 (EX-04) で返す。finished のときは検証済みの qt-report を含む",
    inputSchema: {
      type: "object",
      properties: { lease_id: { type: "string" } },
      required: ["lease_id"],
    },
  },
  {
    name: "qt_exec_send",
    description:
      "Worker に追加入力を送る。approve: true のときは文章ではなく画面の承認ボタンを押し、deny: true のときは許可しないボタンを押す (対応するアダプターのみ)",
    inputSchema: {
      type: "object",
      properties: {
        lease_id: { type: "string" },
        text: { type: "string" },
        approve: { type: "boolean" },
        deny: { type: "boolean" },
      },
      required: ["lease_id"],
    },
  },
  {
    name: "qt_exec_cancel",
    description: "Worker を中断し、lease を返却する",
    inputSchema: {
      type: "object",
      properties: { lease_id: { type: "string" } },
      required: ["lease_id"],
    },
  },
  {
    name: "qt_exec_close",
    description: "Worker の後片付け (アーカイブ等) をして、lease を返却する",
    inputSchema: {
      type: "object",
      properties: { lease_id: { type: "string" } },
      required: ["lease_id"],
    },
  },
];

export function isExecToolName(name: string): boolean {
  return EXEC_TOOLS.some((def) => def.name === name);
}

async function execStart(caps: Caps, hubUrl: string, input: Obj): Promise<Obj> {
  const fetch = caps.fetch;
  // FIX-08: task_id が無い場合は goal からタスクを自動で作る
  let taskId = typeof input.task_id === "string" && input.task_id ? input.task_id : null;
  if (!taskId) {
    const title =
      String(input.goal ?? "")
        .split("\n")[0]
        ?.trim()
        .slice(0, 80) || "タスク";
    const task = (await hubPost(fetch, hubUrl, "/v1/tasks", {
      project_id: input.project_id,
      title,
      data: { goal: input.goal, acceptance: input.acceptance ?? [] },
    })) as Obj;
    taskId = String(task.id);
  }
  const lease = (await hubPost(fetch, hubUrl, "/v1/leases", {
    project_id: input.project_id,
    task_id: taskId,
    executor_id: input.executor_id,
    requires: input.requires,
  })) as Obj;
  const ctx = await fetchLeaseContext(fetch, hubUrl, String(lease.id));
  // Unity の枠がいっぱいの Mac では Unity のプロジェクトの Worker を始めず、lease も返す
  const unityRefusal = await unitySlotCheck(caps, ctx).catch(() => null);
  if (unityRefusal) {
    const released = (await hubPost(fetch, hubUrl, `/v1/leases/${String(lease.id)}/release`, {
      reason: `unity_slots_full: ${unityRefusal.slice(0, 200)}`,
    }).catch(() => null)) as Obj | null;
    return { lease: released ?? lease, error: unityRefusal, code: "unity_slots_full" };
  }
  // FIX-22 (9.1): 作業ブランチは Conductor が決めて QT-BRANCH で渡す。省略時は task ごとの既定名
  // FIX-26 (PJ-05): branch_policy が direct のプロジェクトでは QT-BRANCH は base で QT-PR は none
  const policy = branchPolicyOf(ctx.project.config);
  const isDirect = policy?.mode === "direct";
  const branch = isDirect
    ? (policy as BranchPolicy).base
    : typeof input.branch === "string" && input.branch
      ? input.branch
      : `work/${taskId}`;
  const pr: "draft" | "none" = isDirect ? "none" : "draft";
  const brief = buildBrief({
    lease_id: String(lease.id),
    task_id: taskId,
    branch,
    pr,
    goal: String(input.goal),
    acceptance: (input.acceptance as string[]) ?? [],
    constraints: input.constraints as string[] | undefined,
    extra: input.extra as string | undefined,
  });
  const adapter = createAdapter(caps, ctx.executor.kind);
  if (!adapter)
    return { lease, error: `executor kind ${ctx.executor.kind} のアダプターがありません` };
  try {
    const model = workerModelFor(
      input.work_kind as string | undefined,
      input.model as string | undefined,
    );
    const { external_ref } = await adapter.start(ctx, brief, { model });
    // EX-05 の照合用に QT-BRANCH と QT-PR を lease の external_ref へ控える
    const refWithBranch = { ...external_ref, brief_branch: branch, brief_pr: pr, model };
    const updated = (await hubPatch(fetch, hubUrl, `/v1/leases/${String(lease.id)}`, {
      external_ref_patch: refWithBranch,
    })) as Obj;
    return { lease: updated, external_ref: refWithBranch };
  } catch (err) {
    // FIX-64: 起動に失敗した lease を残すと返す手段が無く実行先を塞ぐので、アダプターが戻した後に返却する
    const message = err instanceof Error ? err.message : String(err);
    const released = (await hubPost(fetch, hubUrl, `/v1/leases/${String(lease.id)}/release`, {
      reason: `start_failed: ${message.slice(0, 200)}`,
    }).catch(() => null)) as Obj | null;
    return {
      lease: released ?? lease,
      error: message,
      // 9.3: 作業フォルダが汚れていて起動しなかったときは needs_input と分かるようにする
      ...(err instanceof HubRequestError ? { code: err.code } : {}),
    };
  }
}

/** PR-01: EX-05 で確かめた報告の PR を Hub の artifact に結びつける。
 *  webhook の artifact が先にあれば task_id と lease_id を足し、無いままなら
 *  App の設定漏れを疑って question_to_human を登録する */
export async function linkReportedPr(
  caps: Caps,
  hubUrl: string,
  ctx: LeaseWithContext,
  status: { state: string; report?: { pr?: string | null } },
): Promise<void> {
  if (status.state !== "finished" || !status.report?.pr) return;
  const fetch = caps.fetch;
  const ref = status.report.pr;
  const prs = (await hubGet(fetch, hubUrl, "/v1/prs", { limit: "500" }).catch(() => ({
    items: [] as { ref: string }[],
  }))) as { items?: { ref: string }[] };
  const found = (prs.items ?? []).some((p) => p.ref === ref);
  if (!found) {
    await hubPost(fetch, hubUrl, "/v1/agenda", {
      kind: "question_to_human",
      content: `PR ${ref} が Hub に記録されていません。GitHub App の設定 (webhook の配信先と対象リポジトリ) を確認してください`,
      ref,
    }).catch(() => undefined);
  }
  await hubPut(fetch, hubUrl, "/v1/artifacts", {
    kind: "pr",
    ref,
    task_id: ctx.lease.task_id,
    lease_id: ctx.lease.id,
  }).catch(() => undefined);
}

/** tool.call で届いた qt_exec_* の呼び出しを実行する */
export async function runExecTool(
  caps: Caps,
  hubUrl: string,
  name: string,
  rawInput: Obj,
): Promise<unknown> {
  const def = EXEC_TOOLS.find((d) => d.name === name);
  if (!def) return { error: { code: "not_found", message: `未知のツールです: ${name}` } };
  const validationErrors = validateJsonSchema(def.inputSchema, rawInput);
  if (validationErrors.length > 0) {
    return { error: { code: "validation_failed", message: validationErrors.join("; ") } };
  }
  const fetch = caps.fetch;
  const input = rawInput;
  try {
    switch (def.name) {
      case "qt_exec_start":
        return await execStart(caps, hubUrl, input);
      case "qt_exec_status": {
        const ctx = await fetchLeaseContext(fetch, hubUrl, String(input.lease_id));
        const status = await adapterFor(caps, ctx).status(ctx);
        await linkReportedPr(caps, hubUrl, ctx, status);
        return status as Obj;
      }
      case "qt_exec_send": {
        if (input.approve === true && input.deny === true) {
          return {
            error: {
              code: "validation_failed",
              message: "qt_exec_send の approve と deny は同時に指定できません",
            },
          };
        }
        const ctx = await fetchLeaseContext(fetch, hubUrl, String(input.lease_id));
        const adapter = adapterFor(caps, ctx);
        if (input.approve === true) {
          if (!adapter.approve) {
            return {
              error: {
                code: "validation_failed",
                message: `executor kind ${ctx.executor.kind} は承認ボタンの操作に対応していません`,
              },
            };
          }
          await adapter.approve(ctx);
          return { ok: true };
        }
        if (input.deny === true) {
          if (!adapter.deny) {
            return {
              error: {
                code: "validation_failed",
                message: `executor kind ${ctx.executor.kind} は許可を断る操作に対応していません`,
              },
            };
          }
          await adapter.deny(ctx);
          return { ok: true };
        }
        if (typeof input.text !== "string" || !input.text) {
          return {
            error: {
              code: "validation_failed",
              message: "qt_exec_send には text か approve: true か deny: true が要ります",
            },
          };
        }
        await adapter.send(ctx, input.text);
        return { ok: true };
      }
      case "qt_exec_cancel": {
        const ctx = await fetchLeaseContext(fetch, hubUrl, String(input.lease_id));
        await adapterFor(caps, ctx).cancel(ctx);
        const lease = (await hubPost(
          fetch,
          hubUrl,
          `/v1/leases/${String(input.lease_id)}/release`,
          { reason: "cancelled" },
        )) as Obj;
        return { ok: true, lease };
      }
      case "qt_exec_close": {
        const ctx = await fetchLeaseContext(fetch, hubUrl, String(input.lease_id));
        await adapterFor(caps, ctx).close(ctx);
        const lease = (await hubPost(
          fetch,
          hubUrl,
          `/v1/leases/${String(input.lease_id)}/release`,
          {
            reason: "closed",
          },
        )) as Obj;
        return { ok: true, lease };
      }
      default:
        throw new HubRequestError(0, "unknown_tool", `unknown exec tool ${def.name}`);
    }
  } catch (err) {
    return toToolResult(err);
  }
}

/** WK-03 用: 起床ループからアダプターの status を引く */
export async function execStatusForLease(
  caps: Caps,
  hubUrl: string,
  lease: { id: string },
): Promise<{
  state: string;
  questions?: string[];
  note?: string;
  last_activity_at?: string;
} | null> {
  const ctx = await fetchLeaseContext(caps.fetch, hubUrl, lease.id);
  const adapter = createAdapter(caps, ctx.executor.kind);
  if (!adapter) return null;
  const status = await adapter.status(ctx);
  await linkReportedPr(caps, hubUrl, ctx, status);
  return status as {
    state: string;
    questions?: string[];
    note?: string;
    last_activity_at?: string;
  };
}

/** FIX-11 用: 起床ループから Worker へ文章を送る */
export async function execSendForLease(
  caps: Caps,
  hubUrl: string,
  lease: { id: string },
  text: string,
): Promise<void> {
  const ctx = await fetchLeaseContext(caps.fetch, hubUrl, lease.id);
  await adapterFor(caps, ctx).send(ctx, text);
}
