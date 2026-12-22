// Muse は 実行ホストの本クローンで uloop から Unity を開くが、Muse の lease には作業フォルダが無く companion-processes の段が当たらない
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { sshHost as museHost } from "./adapters/muse.js";
import { browserWorkHost, workDirShell } from "./adapters/workspace.js";
import type { Caps } from "./caps.js";
import {
  COMPANION_SCAN_SCRIPT,
  UNITY_EDITOR_KIND,
  closeCompanionProcesses,
  companionPids,
} from "./companion-processes.js";
import { runShellOnHost } from "./host-shell.js";
import { hubGet } from "./hub-client.js";
import type { StepEnv } from "./lifecycle.js";
import { HUMAN_ACTIVE_SEC, HUMAN_USE_SCAN_LINES, parseHostScan } from "./workload-budget.js";

/** 同じプロジェクトで動いているほかの lease。本クローンは Worker と Muse で共用なので、あればその Unity を使っている */
export function otherLeaseOnProject(leasesOut: unknown, lease: LeaseWithContext): string | null {
  const items = ((leasesOut as { items?: unknown[] } | null)?.items ?? []) as {
    id: string;
    project_id: string;
  }[];
  return (
    items.find((l) => l.project_id === lease.project.id && l.id !== lease.lease.id)?.id ?? null
  );
}

/** 人間がいま前面で操作している Unity の pid。無ければ空 */
export function unityInUse(scanOut: string): number[] {
  const { humanIdleSec, frontPid } = parseHostScan(scanOut);
  return frontPid !== null && humanIdleSec !== null && humanIdleSec < HUMAN_ACTIVE_SEC
    ? [frontPid]
    : [];
}

/** 閉じたことを1行で返す。閉じなかった理由も返し、何も無ければ null */
export async function closeMuseUnity(
  caps: Caps,
  lease: LeaseWithContext,
  env: StepEnv,
): Promise<string | null> {
  const assigned = browserWorkHost(lease);
  const ref = lease.lease.external_ref;
  if (ref?.runner_request_id && (!assigned || !ref.task_url)) return null;
  const before = ref?.unity_open_before;
  if (ref?.runner_request_id && !Array.isArray(before))
    return "始める前に開いていた Unity の記録が無いので、Unity を閉じない";
  let dir: string;
  try {
    dir = workDirShell(lease);
  } catch {
    return null;
  }
  // ほかの lease を確かめられないまま閉じると、動いている Worker の Unity を落としうる
  if (!env.hubUrl) return "Hub の URL が無く、ほかの lease を確かめられないので閉じない";
  const leases = await hubGet(caps.fetch, env.hubUrl, "/v1/leases", { status: "active" });
  const other = otherLeaseOnProject(leases, lease);
  if (other) return `${other} が同じプロジェクトで動いているので Unity を閉じない`;
  const host = assigned ? assigned.config?.ssh_host : museHost(lease);
  if (typeof host !== "string" || !host) return null;
  const run = async (script: string, init?: { timeoutMs?: number }): Promise<string> => {
    const { result } = await runShellOnHost(caps, host, script, init);
    if (result.exitCode !== 0)
      throw new Error(`${host} で失敗しました (exit ${result.exitCode}): ${result.stderr}`.trim());
    return result.stdout;
  };
  // Unity.app を探す走査は作業先が Mac のときだけ行う。
  if ((await run("uname -s")).trim() !== "Darwin") return null;
  const opened = (before as number[] | undefined) ?? [];
  const inUse = unityInUse(await run(HUMAN_USE_SCAN_LINES.join("\n")));
  const workdir = dir.replace(/^\$HOME/, (await run("printenv HOME")).trim());
  const closed = await closeCompanionProcesses(
    run,
    workdir,
    [UNITY_EDITOR_KIND],
    [...opened, ...inUse],
  );
  const pids = closed[0]?.pids ?? [];
  if (pids.length > 0) return `閉じた: ${host} の Unity (pid ${pids.join(", ")})`;
  const left = companionPids(
    await run(COMPANION_SCAN_SCRIPT),
    workdir,
    [UNITY_EDITOR_KIND],
    opened,
  );
  return left.length > 0 ? `${host} で人間が操作しているので Unity を閉じない` : null;
}
