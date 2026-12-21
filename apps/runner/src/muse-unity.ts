// Muse は 実行ホストの本クローンで uloop から Unity を開くが、Muse の lease には作業フォルダが無く companion-processes の段が当たらない
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { sshHost as museHost } from "./adapters/muse.js";
import { browserWorkHost, workDirShell } from "./adapters/workspace.js";
import type { Caps } from "./caps.js";
import { UNITY_EDITOR_KIND, closeCompanionProcesses } from "./companion-processes.js";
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

/** 人間がその Mac で Unity を前面にして最近操作していれば、作業に使っている */
export function humanUsingUnity(scanOut: string): boolean {
  const scan = parseHostScan(scanOut);
  if (scan.humanIdleSec === null || scan.humanIdleSec >= HUMAN_ACTIVE_SEC) return false;
  return /^Unity\b/.test(scan.frontApp ?? "");
}

/** 閉じたことを1行で返す。閉じなかった理由も返し、何も無ければ null */
export async function closeMuseUnity(
  caps: Caps,
  lease: LeaseWithContext,
  env: StepEnv,
): Promise<string | null> {
  const assigned = browserWorkHost(lease);
  const ref = lease.lease.external_ref;
  if (ref?.runner_request_id && (!assigned || !ref.task_url || ref.muse_unity_clear !== true))
    return null;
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
  const activity = await run(HUMAN_USE_SCAN_LINES.join("\n"));
  if (ref?.runner_request_id && parseHostScan(activity).humanIdleSec === null)
    return "利用状況を確認できないので Unity を閉じない";
  if (humanUsingUnity(activity)) return `${host} で人間が Unity を使っているので閉じない`;
  const workdir = dir.replace(/^\$HOME/, (await run("printenv HOME")).trim());
  const closed = await closeCompanionProcesses(run, workdir, [UNITY_EDITOR_KIND]);
  const pids = closed[0]?.pids ?? [];
  return pids.length > 0 ? `閉じた: ${host} の Unity (pid ${pids.join(", ")})` : null;
}
