import { isSlug } from "@quartetto/core/pure/ids";
import { RUNNER_HEALTH_TTL_MS, type RunnerHealth } from "@quartetto/core/pure/runner-setup";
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

export type RunnerSelection =
  | string[]
  | {
      hosts: string[];
      withoutThread: Set<string>;
      /** 作業フォルダに途中の作業が残っていて、起動前に断るマシン */
      unfinished: Set<string>;
    };

interface Node {
  host_id: string;
  enabled: number;
  health: string | null;
  checked_at: string | null;
}

async function nodes(env: Env) {
  const { results } =
    await env.DB.prepare(`SELECT n.host_id, n.enabled, n.health, n.checked_at, k.id
    FROM runner_nodes n LEFT JOIN connection_keys k ON k.id=n.key_id AND k.revoked_at IS NULL
    ORDER BY n.host_id`).all<Node & { id: string | null }>();
  const configured = new Set(runnerHosts(env));
  for (const row of results) {
    if (row.enabled && row.id) configured.add(row.host_id);
    else configured.delete(row.host_id);
  }
  return { configured, results };
}

// フォルダの確認が遅れても、担当済みの作業の終了報告は受け取る。
export async function authorizedRunners(env: Env) {
  return [...(await nodes(env)).configured];
}

// poll のたびに全端末を読まないよう、1台だけを同じ決まりで確かめる
export async function isAuthorizedRunner(env: Env, host: string) {
  const row = await env.DB.prepare(
    `SELECT n.enabled, k.id FROM runner_nodes n
     LEFT JOIN connection_keys k ON k.id=n.key_id AND k.revoked_at IS NULL
     WHERE n.host_id=?`,
  )
    .bind(host)
    .first<{ enabled: number; id: string | null }>();
  if (!row) return runnerHosts(env).includes(host);
  return !!row.enabled && !!row.id;
}

// 管理対象に切り替えた後は、古い端末鍵と従来の共通鍵に実行権を残さない。
export async function runnerKeyMatches(
  env: Env,
  host: string,
  keyId: string | null,
  includeDisabled = false,
) {
  const node = await env.DB.prepare(
    "SELECT key_id, enabled, pending_hash IS NOT NULL AS pending FROM runner_nodes WHERE host_id=?",
  )
    .bind(host)
    .first<{ key_id: string; enabled: number; pending: number }>();
  if (!node) return runnerHosts(env).includes(host);
  return !node.pending && node.key_id === keyId && (includeDisabled || !!node.enabled);
}

export async function readyRunners(
  env: Env,
  project?: string,
): Promise<Exclude<RunnerSelection, string[]>> {
  const { configured, results } = await nodes(env);
  const withoutThread = new Set<string>();
  const unfinished = new Set<string>();
  for (const row of results) {
    const health: RunnerHealth | null = row.health ? JSON.parse(row.health) : null;
    if (
      !row.checked_at ||
      Date.parse(row.checked_at) < Date.now() - RUNNER_HEALTH_TTL_MS ||
      !health ||
      (project ? health.projects[project] : health.root) !== "ok"
    ) {
      configured.delete(row.host_id);
    }
    if (!health?.muse) withoutThread.add(row.host_id);
    if (project && health?.work?.[project]) unfinished.add(row.host_id);
  }
  return { hosts: [...configured], withoutThread, unfinished };
}

export function runnerHostFor(
  selection: RunnerSelection,
  worker: { host_id: string | null; kind: string },
) {
  const hosts = Array.isArray(selection) ? selection : selection.hosts;
  const profile = runnerProfile(worker.kind);
  if (!profile) return undefined;
  const usable = (id: string) =>
    !profile.thread || Array.isArray(selection) || !selection.withoutThread.has(id);
  if (!worker.host_id) return profile.thread ? hosts.find(usable) : undefined;
  if (!usable(worker.host_id)) return undefined;
  return hosts.includes(worker.host_id) ? worker.host_id : undefined;
}
