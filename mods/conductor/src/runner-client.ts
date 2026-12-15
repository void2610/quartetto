import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import type { HubFetch } from "./caps.js";
import type { Obj } from "./exec-context.js";
import { HubRequestError, hubGet, hubPost } from "./hub-client.js";

type Lease = LeaseWithContext["lease"];

export function workerBrief(input: Obj) {
  const {
    goal,
    acceptance,
    constraints,
    extra,
    branch,
    work_kind,
    model,
    claude_reason,
    from_lease_id,
  } = input;
  return {
    goal,
    acceptance: acceptance ?? [],
    constraints,
    extra,
    branch,
    work_kind,
    model,
    claude_reason,
    from_lease_id,
  };
}

export async function workerLease(fetch: HubFetch, hubUrl: string, leaseId: string) {
  const lease = (await hubGet(fetch, hubUrl, `/v1/leases/${leaseId}`)) as Lease;
  if (lease.id !== leaseId)
    throw new HubRequestError(409, "stale_base", "照会した作業が一致しません");
  return lease;
}

export function queuedWorker(lease: Obj) {
  const ref = lease.external_ref as Obj | undefined;
  if (typeof ref?.runner_request_id !== "string") return null;
  return { lease, external_ref: ref, request_id: ref.runner_request_id, runner_status: "queued" };
}

type Command =
  | { action: "cancel" | "close" | "interrupt" }
  | { action: "set_branch"; brief_branch: string; brief_pr?: string };

export async function controlRunner(
  fetch: HubFetch,
  hubUrl: string,
  lease: Lease,
  command: Command,
) {
  const requestId = lease.external_ref?.runner_request_id;
  if (!requestId) throw new HubRequestError(409, "lease_owner", "担当の Runner がありません");
  const result = (await hubPost(fetch, hubUrl, `/v1/starts/${requestId}/control`, {
    lease_id: lease.id,
    ...command,
  })) as Obj;
  if (result.lease_id !== lease.id || result.task_id !== lease.task_id)
    throw new HubRequestError(409, "stale_base", "起動依頼と lease が一致しません");
  const pending = result.status !== "failed" && result.status !== "finished";
  return {
    ok: true,
    request_id: requestId,
    runner_status: result.status,
    pending,
    lease: await workerLease(fetch, hubUrl, String(lease.id)),
    reason: result.reason,
  };
}
