import { isSlug } from "@quartetto/core/pure/ids";
import { runnerProfile } from "@quartetto/core/pure/worker-target";
import type { Env } from "./env.js";

// 作業ホストのないブラウザ操作は先頭の Runner が引き受ける。
export function runnerHosts(env: Pick<Env, "START_RUNNER_HOST">) {
  return [
    ...new Set(
      (env.START_RUNNER_HOST ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter(isSlug),
    ),
  ];
}

export function runnerHostFor(hosts: string[], worker: { host_id: string | null; kind: string }) {
  const profile = runnerProfile(worker.kind);
  if (!profile) return undefined;
  if (!worker.host_id) return profile.thread ? hosts[0] : undefined;
  return hosts.includes(worker.host_id) ? worker.host_id : undefined;
}
