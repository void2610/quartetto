import {
  type AgentAdapter,
  type LeaseWithContext,
  adapterKindOf,
} from "@quartetto/core/pure/worker";
import { runnerProfile, threadOwner } from "@quartetto/core/pure/worker-target";
import { createAdapter } from "./adapters/registry.js";
import type { Caps, HubFetch } from "./caps.js";
import { HubRequestError, hubGet } from "./hub-client.js";

export type Obj = Record<string, unknown>;

export async function fetchLeaseContext(
  fetch: HubFetch,
  hubUrl: string,
  leaseId: string,
  reader?: string | { requestId: string; digest: string },
  knownLease?: Obj,
): Promise<LeaseWithContext> {
  const lease =
    knownLease ??
    ((await hubGet(
      fetch,
      hubUrl,
      `/v1/leases/${leaseId}`,
      typeof reader === "string" ? { runner_task: "1" } : undefined,
    )) as Obj);
  const { runner_task: runnerTask, ...leaseView } = lease;
  if (knownLease && knownLease.id !== leaseId)
    throw new HubRequestError(409, "stale_base", "照会した作業が一致しません");
  const runnerRequestId = typeof reader === "string" ? reader : reader?.requestId;
  const owner = (lease.external_ref as Obj | undefined)?.runner_request_id;
  if (owner !== runnerRequestId)
    throw new HubRequestError(409, "lease_owner", "この lease は別の起動元が管理しています");
  const project = (await hubGet(fetch, hubUrl, `/v1/projects/${String(lease.project_id)}`)) as Obj;
  const ctx: LeaseWithContext = {
    lease: leaseView as LeaseWithContext["lease"],
    // 値はエージェント・台・提供先の行から組み立てる
    worker: {
      id: String(lease.agent_id),
      kind: "",
      capabilities: [],
      config: {},
    },
    project: project as LeaseWithContext["project"],
  };
  if (typeof lease.task_id === "string") {
    const inline = typeof reader === "string" ? (runnerTask as Obj | undefined) : undefined;
    ctx.task = (
      inline?.id === lease.task_id
        ? inline
        : await hubGet(fetch, hubUrl, `/v1/tasks/${lease.task_id}`)
    ) as LeaseWithContext["task"];
  }
  // 起動時と許可操作の直前は、キャッシュの期限内でも変更済みの操作先を使わない。
  const refreshConfig =
    typeof reader === "object" ||
    (!!runnerRequestId &&
      !(lease.external_ref as Obj)?.run_dir &&
      !(lease.external_ref as Obj)?.task_url);
  if (typeof lease.host_id === "string") {
    ctx.host = (await hubGet(fetch, hubUrl, `/v1/hosts/${lease.host_id}`, undefined, {
      refreshConfig,
    })) as LeaseWithContext["host"];
  }
  if (typeof lease.agent_id === "string") {
    ctx.agent = (await hubGet(fetch, hubUrl, `/v1/agents/${lease.agent_id}`, undefined, {
      refreshConfig,
    })) as LeaseWithContext["agent"];
    const control = ctx.agent?.config?.control_host;
    // Runner には他のホストの設定を渡さず、アダプターの専用接続で操作する。
    if (typeof control === "string" && (typeof reader !== "string" || control === ctx.host?.id)) {
      ctx.controlHost =
        control === ctx.host?.id
          ? ctx.host
          : ((await hubGet(fetch, hubUrl, `/v1/hosts/${control}`, undefined, {
              refreshConfig,
            })) as LeaseWithContext["controlHost"]);
    }
  }
  if (typeof lease.provider_id === "string") {
    ctx.provider = (await hubGet(
      fetch,
      hubUrl,
      `/v1/providers/${lease.provider_id}`,
    )) as LeaseWithContext["provider"];
  }
  if (typeof reader === "object") {
    const profile = runnerProfile(ctx.agent?.kind ?? "");
    if (
      !profile?.approval ||
      !profile.thread ||
      !ctx.controlHost ||
      ctx.controlHost.id !== threadOwner(profile.thread, ctx.lease.external_ref)
    )
      throw new HubRequestError(409, "lease_owner", "承認先の操作ホストが変わっています");
    ctx.runnerPermissionDigest = reader.digest;
  }
  ctx.worker = {
    id: ctx.agent?.id ?? String(lease.agent_id),
    kind: adapterKindOf(ctx),
    capabilities: (ctx.agent?.abilities as string[] | undefined) ?? [],
    config: {
      ...(ctx.host?.config ?? {}),
      ...(ctx.agent?.config ?? {}),
      ...(ctx.provider
        ? {
            api_key_file: ctx.provider.api_key_file,
            base_url: ctx.provider.base_url,
            auth_env: ctx.provider.auth_env,
            model: ctx.provider.model,
          }
        : {}),
    },
  };
  return ctx;
}

export function adapterFor(caps: Caps, ctx: LeaseWithContext): AgentAdapter {
  const kind = adapterKindOf(ctx);
  const adapter = createAdapter(caps, kind);
  if (!adapter) throw new HubRequestError(0, "no_adapter", `${kind} のアダプターがありません`);
  return adapter;
}
