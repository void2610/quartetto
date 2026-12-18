import { validateQtReport } from "@quartetto/core/pure/report";
import type { AgentAdapter, ExecStatus, LeaseWithContext } from "@quartetto/core/pure/worker";
import {
  type ClaimedInstruction,
  type DeliveryResult,
  type WorkerInstruction,
  canDeliverInstruction,
  sessionInstructionTiming,
} from "@quartetto/core/pure/worker-instruction";
import { WORKER_PROFILES } from "@quartetto/core/pure/worker-profile";
import { runnerProfile, sameThread } from "@quartetto/core/pure/worker-target";
import { InstructionRejected } from "./adapters/instruction-error.js";
import type { Caps, HubFetch } from "./caps.js";
import { HubRequestError, hubGet, hubPost } from "./hub-client.js";

type Lease = LeaseWithContext["lease"];
const path = (lease: Lease) => `/v1/leases/${lease.id}/instructions`;
const receiver = (lease: Lease) => ({
  task_id: lease.task_id,
  runner_request_id: lease.external_ref?.runner_request_id,
});
export const supportsInstructions = (lease: Lease) =>
  typeof lease.instruction_revision === "number" &&
  !!lease.task_id &&
  lease.external_ref?.organizer !== true;

export async function sealInstructions(
  fetch: HubFetch,
  hubUrl: string,
  lease: Lease,
  cancel = false,
) {
  if (
    !supportsInstructions(lease) ||
    lease.instruction_closed === true ||
    lease.status === "released"
  )
    return;
  await hubPost(fetch, hubUrl, `${path(lease)}/seal`, {
    ...receiver(lease),
    revision: lease.instruction_revision,
    cancel,
  });
}

export async function instructionHistory(fetch: HubFetch, hubUrl: string, lease: Lease) {
  if (!lease.instruction_revision) return {};
  const out = (await hubGet(fetch, hubUrl, path(lease))) as { items: WorkerInstruction[] };
  return {
    instructions: out.items.map(({ request_id, state, timing, detail, updated_at }) => ({
      request_id,
      state,
      timing,
      detail,
      updated_at,
    })),
  };
}

export function hasPending(lease: Lease) {
  return (
    Number(lease.instruction_pending) > 0 &&
    lease.instruction_closed !== true &&
    lease.status !== "released"
  );
}

export type OnDispatch = (fetch: HubFetch, hubUrl: string, lease: Lease) => Promise<void>;

export async function deliverInstruction(
  caps: Caps,
  hubUrl: string,
  ctx: LeaseWithContext,
  adapter: AgentAdapter,
  status: Pick<ExecStatus, "state"> & { approval_waiting?: boolean },
  { specific, onDispatch }: { specific?: string; onDispatch?: OnDispatch } = {},
) {
  const lease = ctx.lease;
  if (
    !supportsInstructions(lease) ||
    (!specific && !hasPending(lease)) ||
    lease.status === "released" ||
    lease.instruction_closed === true
  )
    return null;
  const canSend =
    !status.approval_waiting &&
    canDeliverInstruction(
      sessionInstructionTiming(WORKER_PROFILES[adapter.kind], lease.external_ref),
      status.state,
    );
  const tracked = lease.external_ref?.live_input ? adapter.delivery : undefined;
  if (!canSend && !tracked) return null;
  const base = path(lease);
  const query = tracked ? (canSend ? "?receipts=1" : "?receipts=only") : "";
  const { item, receipts } = (await hubPost(caps.fetch, hubUrl, `${base}/claim${query}`, {
    ...receiver(lease),
    turn_ended: status.state !== "working",
    request_id: specific,
    revision: specific ? undefined : lease.instruction_revision,
  })) as { item: ClaimedInstruction | null; receipts?: string[] };
  const record = (
    delivery_id: string,
    state: DeliveryResult | "sending",
    detail?: string,
    timing?: "after_turn",
  ) => {
    // 通信断の再試行は受領結果だけに限り、アダプターへの送信は繰り返さない。
    const result = () =>
      hubPost(caps.fetch, hubUrl, `${base}/result`, {
        ...receiver(lease),
        delivery_id,
        state,
        detail,
        timing,
      }) as Promise<WorkerInstruction>;
    return result().catch(result);
  };
  if (!item) {
    if (!specific && tracked) {
      for (const id of receipts ?? []) {
        const state = await tracked.receipt(ctx, id);
        if (state !== "sending")
          return record(
            id,
            state,
            state === "unknown"
              ? "CLI からの受領を確認できません"
              : state === "failed"
                ? "CLI が追加指示を拒否しました"
                : undefined,
          );
      }
    }
    return null;
  }
  if (
    item.lease_id !== lease.id ||
    item.task_id !== lease.task_id ||
    !item.delivery_id ||
    (specific && item.request_id !== specific)
  ) {
    throw new HubRequestError(409, "stale_base", "追加指示の宛先が一致しません");
  }
  let state: DeliveryResult | "sending" = "delivered";
  let detail: string | undefined;
  let timing: "after_turn" | undefined;
  try {
    if (!canSend) throw new InstructionRejected("作業中は追加指示を送れません");
    if (tracked && receipts) {
      const outcome = await tracked.send(ctx, item.text, item.delivery_id);
      if (outcome === "sending") {
        state = "sending";
        detail = "CLI の応答を待っています";
      } else if (outcome === "delivered_after_turn") {
        timing = "after_turn";
      }
    } else await adapter.send(ctx, item.text);
  } catch (error) {
    state = error instanceof InstructionRejected ? "failed" : "unknown";
    detail =
      error instanceof InstructionRejected
        ? error.message.slice(0, 300)
        : "送信結果を確認できません。会話の履歴を確認してください";
  }
  if (state !== "failed") await onDispatch?.(caps.fetch, hubUrl, lease);
  return record(item.delivery_id, state, detail, timing);
}

export async function enqueueInstruction(
  fetch: HubFetch,
  hubUrl: string,
  lease: Lease,
  text: string,
  requestId?: string,
) {
  const request_id =
    requestId ?? `mod-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return (await hubPost(fetch, hubUrl, path(lease), {
    request_id,
    task_id: lease.task_id,
    text,
  })) as WorkerInstruction;
}

export function instructionResult(item: WorkerInstruction) {
  const { request_id, state, timing, detail } = item;
  return {
    ok: state !== "failed" && state !== "unknown",
    instruction: { request_id, state, timing, detail },
  };
}

export async function submitInstruction(
  caps: Caps,
  hubUrl: string,
  ctx: LeaseWithContext,
  adapter: AgentAdapter,
  text: string,
  requestId?: string,
  onDispatch?: OnDispatch,
) {
  const item = await enqueueInstruction(caps.fetch, hubUrl, ctx.lease, text, requestId);
  if (item.state !== "queued" || ctx.lease.external_ref?.runner_request_id) return item;
  // 次の見回りでも拾えるので、照会できないときは Hub に残す。
  const status = await adapter.status(ctx).catch(() => null);
  if (!status) return item;
  return (
    (await deliverInstruction(caps, hubUrl, ctx, adapter, status, {
      specific: item.request_id,
      onDispatch,
    })) ?? item
  );
}

export async function runnerStart(fetch: HubFetch, hubUrl: string, lease: Lease) {
  const start = (await hubGet(
    fetch,
    hubUrl,
    `/v1/starts/${String(lease.external_ref?.runner_request_id)}`,
  )) as {
    lease_id: string;
    task_id: string;
    status: string;
    reason: string | null;
    control?: "cancel" | "close" | "interrupt" | null;
    version: number;
    kind: string;
    external_ref?: Record<string, unknown>;
    result: Record<string, unknown> | null;
  };
  if (start.lease_id !== lease.id || start.task_id !== lease.task_id)
    throw new HubRequestError(409, "stale_base", "起動依頼と作業が一致しません");
  return start;
}

type Start = Awaited<ReturnType<typeof runnerStart>>;
function permission(start: Start) {
  const result = start.result;
  if (
    !runnerProfile(start.kind)?.approval ||
    start.status !== "held" ||
    start.control === "cancel" ||
    start.control === "interrupt" ||
    result?.state !== "needs_input" ||
    result.approval_waiting !== true ||
    typeof result.permission_digest !== "string" ||
    !/^[a-f0-9]{64}$/.test(result.permission_digest) ||
    typeof result.permission_request !== "string" ||
    !result.permission_request
  )
    return null;
  return {
    id: `${start.lease_id}-${start.version}`,
    digest: result.permission_digest,
    text: result.permission_request,
    title: result.permission_chat_title,
  };
}

export async function runnerPermission(fetch: HubFetch, hubUrl: string, lease: Lease, id: unknown) {
  const start = await runnerStart(fetch, hubUrl, lease);
  const card = permission(start);
  const thread = runnerProfile(start.kind)?.thread;
  const ref = lease.external_ref;
  if (
    !card ||
    card.id !== id ||
    lease.status !== "active" ||
    typeof ref?.runner_request_id !== "string" ||
    !thread ||
    !sameThread(thread, start.external_ref, ref)
  )
    throw new HubRequestError(
      409,
      "stale_base",
      "qt_exec_status で現在の承認内容を確認し、permission_id を指定してください",
    );
  return { requestId: ref.runner_request_id, digest: card.digest };
}

function runnerState(start: Start, lease: Lease): ExecStatus {
  if (start.status === "finished") {
    const report = validateQtReport(start.result);
    if (!report || report.lease_id !== lease.id || report.task_id !== lease.task_id)
      return { state: "needs_input", questions: ["Runner の終了報告を確認できませんでした"] };
    return { state: "finished", report: { ...start.result, ...report } };
  }
  if (start.status === "failed")
    return { state: "failed", reason: start.reason ?? "Worker が終了しました" };
  if (start.control === "cancel") return { state: "working", note: "停止を確認しています" };
  if (start.status === "held") {
    if (start.result?.state === "usage_limited")
      return {
        state: "usage_limited",
        ...(typeof start.result.resets_at === "string"
          ? { resets_at: start.result.resets_at }
          : {}),
      };
    return { state: "needs_input", questions: [start.reason ?? "Runner の確認待ちです"] };
  }
  if (start.status === "queued")
    return { state: "working", note: start.reason ?? "Runner の起動待ちです" };
  return {
    state: "working",
    note: typeof lease.activity_text === "string" ? lease.activity_text : undefined,
    last_activity_at:
      typeof lease.last_activity_at === "string" ? lease.last_activity_at : undefined,
  };
}

export async function runnerStatus(fetch: HubFetch, hubUrl: string, lease: Lease) {
  const start = await runnerStart(fetch, hubUrl, lease);
  const card = permission(start);
  const summary = runnerState(start, lease);
  return {
    ...summary,
    runner_status: start.status,
    ...(start.control ? { runner_control: start.control } : {}),
    ...(card
      ? {
          approval_waiting: true,
          permission_id: card.id,
          permission_request: card.text,
          ...(typeof card.title === "string" ? { permission_chat_title: card.title } : {}),
        }
      : {}),
    ...(lease.status === "released"
      ? {
          lease_released: true,
          released_at: lease.released_at,
          release_reason: lease.release_reason,
        }
      : {}),
    ...(await instructionHistory(fetch, hubUrl, lease)),
  };
}
