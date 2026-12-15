import type { Caps } from "../src/caps.js";
import { type Obj, fetchLeaseContext } from "../src/exec-context.js";
import { hubPatch, hubPost } from "../src/hub-client.js";
import { toToolResult } from "../src/tools.js";
import { startLeasedWorker } from "../src/worker-start.js";

// 配置と待ち行列は Hub の結合テストで扱い、ここでは起動前チェックとアダプターだけを動かす。
export async function startFixtureWorker(caps: Caps, hub: string, input: Obj) {
  const lease = (await hubPost(caps.fetch, hub, "/v1/leases", input)) as Obj;
  const path = `/v1/leases/${String(lease.id)}`;
  const ctx = await fetchLeaseContext(caps.fetch, hub, String(lease.id));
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
