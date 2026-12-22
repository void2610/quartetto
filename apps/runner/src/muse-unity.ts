// Muse は作業先の Mac に ssh で入り、本クローンで uloop から Unity を開く。
// その場所は Hub に登録した作業フォルダと同じとは限らないので、フォルダの名前で見分ける
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { sshHost as museHost } from "./adapters/muse.js";
import { browserWorkHost } from "./adapters/workspace.js";
import type { Caps } from "./caps.js";
import {
  COMPANION_SCAN_SCRIPT,
  UNITY_EDITOR_KIND,
  companionCloseScript,
  parseCompanionPs,
  uloopUnities,
  withDescendants,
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

/** 渡した pid のうち、ssh 越しに開かれたものを出す。台の上の人やセッションが開いたものは出ない */
export const openedOverSshScript = (pids: readonly number[]): string =>
  [
    "PATH=/bin:/usr/bin:$PATH",
    `for p in ${pids.join(" ")}; do ps eww -o command= -p $p | grep -q ' SSH_CONNECTION=' && echo $p; done`,
    "true",
  ].join("\n");

/** リポジトリのクローンを置いたフォルダか。Runner は書類フォルダを読む許可が無いと止まるので、名前だけで決める */
const isCloneOf = (repo: string, dir: string): boolean =>
  dir.split("/").at(-1)?.toLowerCase() === repo.split("/").at(-1)?.toLowerCase();

/** この作業で開いた Unity を閉じる。閉じたことか閉じなかった理由を1行で返し、何も無ければ null */
export async function closeMuseUnity(
  caps: Caps,
  lease: LeaseWithContext,
  env: StepEnv,
): Promise<string | null> {
  const assigned = browserWorkHost(lease);
  const ref = lease.lease.external_ref;
  const repo = lease.project.repo;
  if (!repo || (ref?.runner_request_id && (!assigned || !ref.task_url))) return null;
  const before = ref?.unity_open_before;
  if (ref?.runner_request_id && !Array.isArray(before))
    return "始める前に開いていた Unity の記録が無いので、Unity を閉じない";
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
  const procs = parseCompanionPs(await run(COMPANION_SCAN_SCRIPT));
  const opened = uloopUnities(procs)
    .filter(
      (u) =>
        isCloneOf(repo, u.project) && !((before as number[] | undefined) ?? []).includes(u.pid),
    )
    .map((u) => u.pid);
  if (opened.length === 0) return null;
  const mine = (await run(openedOverSshScript(opened))).split("\n").filter(Boolean).map(Number);
  if (mine.length === 0) return null;
  const inUse = unityInUse(await run(HUMAN_USE_SCAN_LINES.join("\n")));
  const roots = mine.filter((pid) => !inUse.includes(pid));
  if (roots.length === 0) return `${host} で人間が操作しているので Unity を閉じない`;
  const { graceSeconds } = UNITY_EDITOR_KIND;
  await run(companionCloseScript(withDescendants(procs, roots), graceSeconds), {
    timeoutMs: (graceSeconds + 30) * 1000,
  });
  return `閉じた: ${host} の Unity (pid ${roots.join(", ")})`;
}
