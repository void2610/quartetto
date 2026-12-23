import { projectLocalOf, repoDirName, workspaceFor } from "@quartetto/core/pure/workspace-path";
export {
  type ProjectLocal,
  projectLocalsOf,
  projectLocalOf,
  repoDirName,
} from "@quartetto/core/pure/workspace-path";
import { type LeaseWithContext, leaseConfigString, profileOf } from "@quartetto/core/pure/worker";
import type { Caps } from "../caps.js";
import { runShellOnHost, shellQuoteHomePath } from "../host-shell.js";
import { HOST_JOB_PREFIX } from "./host-platform.js";

export function sshHost(lease: LeaseWithContext): string {
  return leaseConfigString(lease, "ssh_host");
}

// ブラウザを操作する台とは別に、割り当てた Mac で Unity などを動かす。
export function browserWorkHost(lease: LeaseWithContext) {
  if (
    profileOf(lease)?.session !== "browser" ||
    !lease.lease.host_id ||
    lease.host?.id !== lease.lease.host_id
  )
    return null;
  return lease.host;
}

/** local.path を Mac 側のシェルで使う形にする ($HOME 始まりか絶対パス) */
function localShellPath(path: string): string {
  if (path === "~") return "$HOME";
  return path.startsWith("~/") ? `$HOME/${path.slice(2)}` : path;
}

/** シェルに展開させるのは先頭の HOME だけにする */
export function workDirArgument(lease: LeaseWithContext): string {
  return shellQuoteHomePath(workDirShell(lease).replace(/^\$HOME\//, "~/"));
}

/** Worker の作業フォルダ。そのマシンの既存のクローンを使い回し、作業ごとに複製しない */
export function workDirShell(lease: LeaseWithContext): string {
  const assigned = browserWorkHost(lease);
  const ssh = assigned ? assigned.config?.ssh_host : leaseConfigString(lease, "ssh_host");
  if (typeof ssh !== "string" || !ssh) throw new Error("作業ホストの ssh_host がありません");
  const host =
    assigned ?? (profileOf(lease)?.session === "browser" ? lease.controlHost : lease.host);
  const id = host?.id ?? lease.lease.host_id ?? ssh;
  const path = workspaceFor(
    {
      id,
      config: {
        ssh_host: ssh,
        repo_root:
          host?.config?.repo_root ?? (assigned ? undefined : lease.worker.config?.repo_root),
      },
    },
    lease.project,
  );
  if (path) return localShellPath(path);
  const local = projectLocalOf(lease.project.config, ssh);
  if (local) throw new Error("このプロジェクトは指定されたホストでしか動かせません");
  if (assigned) throw new Error("割り当てたホストに作業フォルダがありません");
  const root = leaseConfigString(lease, "repo_root");
  return `${localShellPath(root.replace(/\/+$/, ""))}/${repoDirName(lease.project.repo)}`;
}

/** workDirShell の $HOME を home に置き換えた絶対パス (plist や記録のキーは絶対パスで書く) */
export function absWorkDir(lease: LeaseWithContext, home: string): string {
  return workDirShell(lease).replace(/^\$HOME/, home);
}

export function localPaths(lease: LeaseWithContext) {
  const repoDir = workDirShell(lease);
  const repo = repoDir.split("/").pop() ?? repoDir;
  const leaseId = lease.lease.id;
  return {
    repo,
    /** R-38: Worker は人間が普段使うこのフォルダでそのまま作業する */
    repoDir,
    label: `${HOST_JOB_PREFIX}${leaseId}`,
    stateDir: "$HOME/.local/share/quartetto",
    log: `$HOME/.local/share/quartetto/spawn-${leaseId}.log`,
    /** FIX-30: lease ごとの settings (リポジトリの外に置く) */
    settings: `$HOME/.local/share/quartetto/settings-${leaseId}.json`,
  };
}

/** lease の Mac でスクリプトを走らせ、標準出力を返す。終了コードが 0 でなければ投げる */
export async function runOnLeaseHost(
  caps: Caps,
  lease: LeaseWithContext,
  script: string,
  init?: { timeoutMs?: number; stdin?: string },
): Promise<string> {
  const host = sshHost(lease);
  const { result, local } = await runShellOnHost(caps, host, script, init);
  if (result.exitCode !== 0) {
    const where = local ? `ローカル (${host})` : `ssh ${host}`;
    throw new Error(
      `${where} で失敗しました (exit ${result.exitCode}): ${result.stderr || result.stdout}`.trim(),
    );
  }
  return result.stdout;
}

/** 作業フォルダの絶対パス。start が記録していなければ Mac の $HOME から求める */
export async function leaseWorkdir(caps: Caps, lease: LeaseWithContext): Promise<string> {
  const recorded = lease.lease.external_ref?.workdir;
  if (typeof recorded === "string" && recorded) return recorded;
  return absWorkDir(lease, (await runOnLeaseHost(caps, lease, "printenv HOME")).trim());
}
