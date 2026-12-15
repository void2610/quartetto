import { type LeaseWithContext, leaseConfigString } from "@quartetto/core/pure/worker";
import type { Caps } from "../caps.js";
import { runShellOnHost } from "../host-shell.js";
import { HOST_JOB_PREFIX } from "./host-platform.js";

export function sshHost(lease: LeaseWithContext): string {
  return leaseConfigString(lease, "ssh_host");
}

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

export type ProjectLocal = { host: string; path: string };

/** projects.config.local (FIX-36)。~/Documents/GitHub の外のプロジェクトの置き場。{host, path} 1つか、エージェントごとの配列 */
export function projectLocalsOf(
  config: Record<string, unknown> | null | undefined,
): ProjectLocal[] {
  const raw = config?.local;
  const items = Array.isArray(raw) ? raw : [raw];
  return items.flatMap((item) => {
    const { host, path } = asRecord(item);
    if (typeof host !== "string" || !host || typeof path !== "string" || !path) return [];
    return [{ host, path: path.replace(/\/+$/, "") || "/" }];
  });
}

/** host のエージェントの置き場。合うものが無ければ最初のもの (起動は start が host の違いで止める) */
export function projectLocalOf(
  config: Record<string, unknown> | null | undefined,
  host?: string | null,
): ProjectLocal | null {
  const locals = projectLocalsOf(config);
  return locals.find((local) => local.host === host) ?? locals[0] ?? null;
}

function agentHost(lease: LeaseWithContext): string {
  return leaseConfigString(lease, "ssh_host");
}

/** local.path を Mac 側のシェルで使う形にする ($HOME 始まりか絶対パス) */
function localShellPath(path: string): string {
  if (path === "~") return "$HOME";
  return path.startsWith("~/") ? `$HOME/${path.slice(2)}` : path;
}

/**
 * Worker の作業フォルダ。準備の段が別の作業フォルダを用意していれば (external_ref.prepared_workdir、
 * served-folder の段) それ、無ければプロジェクトのフォルダ (projectWorkDirShell)
 */
export function workDirShell(lease: LeaseWithContext): string {
  const prepared = lease.lease.external_ref?.prepared_workdir;
  if (typeof prepared === "string" && prepared) return prepared;
  return projectWorkDirShell(lease);
}

/** プロジェクトのフォルダ。local.path があればそれ、無ければ <agent の repo_root>/<repo>。Mac 側のシェルで使う形 */
export function projectWorkDirShell(lease: LeaseWithContext): string {
  const local = projectLocalOf(lease.project.config, agentHost(lease));
  if (local) return localShellPath(local.path);
  const root = leaseConfigString(lease, "repo_root");
  return `${localShellPath(root.replace(/\/+$/, ""))}/${repoDirName(lease.project.repo)}`;
}

/** workDirShell の $HOME を home に置き換えた絶対パス (plist や記録のキーは絶対パスで書く) */
export function absWorkDir(lease: LeaseWithContext, home: string): string {
  return workDirShell(lease).replace(/^\$HOME/, home);
}

/** project.repo (URL でも owner/repo でも) から ~/Documents/GitHub/<repo> の名前を取る */
export function repoDirName(repo: string | null | undefined): string {
  if (!repo) throw new Error("project に repo がありません");
  const trimmed = repo.replace(/\/+$/, "").replace(/\.git$/, "");
  const name = trimmed.split(/[/:]/).pop() ?? "";
  if (!name) throw new Error(`repo からフォルダ名を決められません: ${repo}`);
  return name;
}

/** lease ごとのパスとラベル (すべて Mac 側の $HOME 基準) */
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
