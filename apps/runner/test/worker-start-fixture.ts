import type { Caps } from "../src/caps.js";
import { type Obj, fetchLeaseContext } from "../src/exec-context.js";
import { HubRequestError, hubGet, hubPatch, hubPost } from "../src/hub-client.js";
import { startLeasedWorker } from "../src/worker-start.js";

export function toToolResult(err: unknown): {
  error: { code: string; message: string; details?: Record<string, unknown> };
} {
  if (err instanceof HubRequestError) {
    return {
      error: {
        code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      },
    };
  }
  return { error: { code: "internal", message: String(err) } };
}

// 配置と待ち行列は Hub の結合テストで扱い、ここでは起動前チェックとアダプターだけを動かす。
export async function startFixtureWorker(caps: Caps, hub: string, input: Obj) {
  const lease = (await hubPost(caps.fetch, hub, "/v1/leases", input)) as Obj;
  const path = `/v1/leases/${String(lease.id)}`;
  const request = "fixture-job";
  const row = (await hubGet(caps.fetch, hub, path)) as Obj;
  const ctx = await fetchLeaseContext(caps.fetch, hub, String(lease.id), request, {
    ...row,
    external_ref: { ...(row.external_ref as Obj), runner_request_id: request },
  });
  try {
    return await startLeasedWorker(caps, hub, ctx, input, String(input.task_id), {
      save: async (ref) =>
        (await hubPatch(caps.fetch, hub, path, { external_ref_patch: ref })) as Obj,
      release: (code, reason) =>
        hubPost(caps.fetch, hub, `${path}/release`, { reason: `${code}: ${reason}` }),
    });
  } catch (err) {
    return toToolResult(err);
  }
}

export function decodedLaunch(script: string) {
  return [...script.matchAll(/printf %s '([A-Za-z0-9+/=]+)'/g)]
    .map((m) => Buffer.from(m[1] ?? "", "base64").toString("utf8"))
    .join("\n");
}
