// CI の足場 (self-hosted ランナー・実行先) が落ちて CI が順番待ちのまま走らない、を拾う (conductor-wake.md B の理由)。
// GitHub の API は1時間5000回をほかの道具と分け合うので、回数は洗う間隔と対象の PR を絞って抑える。
import type { Caps } from "./caps.js";
import { hubGet } from "./hub-client.js";
import type { OpenPrLike } from "./wake.js";

/** 待ち続けていると見なす長さと、洗う間隔 */
export const CI_QUEUED_MS = 15 * 60_000;
export const CI_QUEUE_CHECK_EVERY_MS = 5 * 60_000;
export const RUNNER_CHECK_EVERY_MS = 30 * 60_000;
export const RUNNER_OWNERS = ["sample-team-org", "sample-team"];

const QUEUED_STATUSES = ["queued", "waiting", "pending", "requested"];

interface CheckRunLike {
  name?: string;
  status?: string;
  started_at?: string | null;
}

/** 走り出さずに待っている check run があり、走っているものが無いか。待ち始めが CI_QUEUED_MS を過ぎたものの名前を返す */
export function queuedCheckRuns(runs: readonly CheckRunLike[], now: number): string[] {
  if (runs.some((r) => r.status === "in_progress")) return [];
  return runs
    .filter(
      (r) =>
        QUEUED_STATUSES.includes(r.status ?? "") &&
        r.started_at &&
        now - Date.parse(r.started_at) >= CI_QUEUED_MS,
    )
    .map((r) => r.name ?? "(名前なし)");
}

/** Hub の記録で CI がまだ決まらず、CI_QUEUED_MS 以上動きの無い PR。ここだけ GitHub に問う */
export function ciQueueCandidates(prs: readonly OpenPrLike[], now: number): OpenPrLike[] {
  return prs.filter((pr) => {
    if (!pr.project_id || !pr.data?.head_sha) return false;
    const ci = pr.data.ci ?? null;
    if (ci === "passed" || ci === "failed") return false;
    return now - Date.parse(pr.updated_at) >= CI_QUEUED_MS;
  });
}

async function ghJson<T>(caps: Caps, path: string): Promise<T | null> {
  const r = await caps.processRun(["gh", "api", path]).catch(() => null);
  if (!r || r.exitCode !== 0) return null;
  try {
    return JSON.parse(r.stdout) as T;
  } catch {
    return null;
  }
}

/** 走り出さずに待っている PR (ref と、待っている check の名前) */
export async function stuckCiPrs(
  caps: Caps,
  prs: readonly OpenPrLike[],
  now: number,
): Promise<{ ref: string; queued: string[] }[]> {
  const out: { ref: string; queued: string[] }[] = [];
  for (const pr of ciQueueCandidates(prs, now)) {
    const repo = pr.ref.split("#")[0];
    const checks = await ghJson<{ check_runs?: CheckRunLike[] }>(
      caps,
      `repos/${repo}/commits/${pr.data?.head_sha}/check-runs?per_page=100`,
    );
    const queued = queuedCheckRuns(checks?.check_runs ?? [], now);
    if (queued.length > 0) out.push({ ref: pr.ref, queued });
  }
  return out;
}

interface RunnerLike {
  name?: string;
  status?: string;
}

/** offline の self-hosted ランナー。組織の一覧が取れない owner (個人) は、Hub が追うその owner のリポジトリで見る */
export async function offlineRunners(caps: Caps, hubUrl: string): Promise<string[]> {
  const down = new Set<string>();
  const repos = (
    (await hubGet(caps.fetch, hubUrl, "/v1/projects").catch(() => null)) as {
      items?: { repo?: string; status?: string }[];
    } | null
  )?.items;
  for (const owner of RUNNER_OWNERS) {
    const org = await ghJson<{ runners?: RunnerLike[] }>(
      caps,
      `orgs/${owner}/actions/runners?per_page=100`,
    );
    const scopes: { label: string; runners: RunnerLike[] }[] = org
      ? [{ label: owner, runners: org.runners ?? [] }]
      : [];
    if (!org) {
      for (const p of repos ?? []) {
        if (!p.repo?.startsWith(`${owner}/`) || (p.status && p.status !== "active")) continue;
        const r = await ghJson<{ runners?: RunnerLike[] }>(
          caps,
          `repos/${p.repo}/actions/runners?per_page=100`,
        );
        if (r) scopes.push({ label: p.repo, runners: r.runners ?? [] });
      }
    }
    for (const s of scopes)
      for (const r of s.runners)
        if (r.status === "offline") down.add(`${s.label}/${r.name ?? "?"}`);
  }
  return [...down].sort();
}
