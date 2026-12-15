// CI の足場 (self-hosted ランナー・エージェント) が落ちて CI が順番待ちのまま走らない、を拾う (conductor-wake.md B の理由)。
// GitHub の API は1時間5000回をほかの道具と分け合うので、回数は洗う間隔と対象の PR を絞って抑える。
import type { Caps } from "./caps.js";
import { hubGet } from "./hub-client.js";
import { state } from "./state.js";
import type { OpenPrLike } from "./wake.js";

/** 待ち続けていると見なす長さと、洗う間隔 */
export const CI_QUEUED_MS = 15 * 60_000;
export const CI_QUEUE_CHECK_EVERY_MS = 5 * 60_000;
export const RUNNER_CHECK_EVERY_MS = 30 * 60_000;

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
  const owners = state.operations?.runner_owners;
  if (!owners?.length) return [];
  const down = new Set<string>();
  const repos = (
    (await hubGet(caps.fetch, hubUrl, "/v1/projects").catch(() => null)) as {
      items?: { repo?: string; status?: string }[];
    } | null
  )?.items;
  for (const owner of owners) {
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

/** workflow run を洗う間隔。active な各リポジトリに状態ごと1回ずつ問うので、check run より間を空ける */
export const WORKFLOW_RUN_CHECK_EVERY_MS = 10 * 60_000;

interface WorkflowRunLike {
  id: number;
  name?: string | null;
  head_branch?: string | null;
  event?: string;
  status?: string;
  created_at: string;
  run_started_at?: string | null;
  pull_requests?: { number: number }[];
}

/** 同じリポジトリの run がこの長さ以内に走り出していれば、待ちはランナーが埋まっている順番待ちとみなす */
export const CI_BUSY_MS = 90 * 60_000;

/** 走っている run のどれかが CI_BUSY_MS 以内に走り出したか。そうなら足場は落ちておらず、待ちは前の run の後ろに並んでいるだけ */
export function runnersBusy(inProgress: readonly WorkflowRunLike[], now: number): boolean {
  return inProgress.some((r) => {
    const started = Date.parse(r.run_started_at ?? r.created_at);
    return Number.isFinite(started) && now - started < CI_BUSY_MS;
  });
}

export interface StuckWorkflowRun {
  repo: string;
  branch: string;
  workflow: string;
  id: number;
  status: string;
  since: string;
  /** 取り消しの候補なら、その理由 (mod は取り消さない。Conductor が判断する) */
  cancelReason?: string;
  prRef?: string;
}

/**
 * 作られてから CI_QUEUED_MS 以上走り出さない workflow run。
 * 同じリポジトリ・ブランチ・ワークフローの待ちが複数あれば古い方を、Hub で open でない PR のブランチの待ちを、取り消しの候補にする
 */
export function stuckWorkflowRuns(
  repo: string,
  runs: readonly WorkflowRunLike[],
  openPrRefs: ReadonlySet<string>,
  now: number,
): StuckWorkflowRun[] {
  const stuck = runs
    .filter(
      (r) =>
        QUEUED_STATUSES.includes(r.status ?? "") && now - Date.parse(r.created_at) >= CI_QUEUED_MS,
    )
    .map((r): StuckWorkflowRun => {
      const prNum = r.pull_requests?.[0]?.number;
      return {
        repo,
        branch: r.head_branch ?? "(不明)",
        workflow: r.name ?? "(名前なし)",
        id: r.id,
        status: r.status ?? "queued",
        since: r.created_at,
        prRef: prNum ? `${repo}#${prNum}` : undefined,
      };
    });
  const groups = new Map<string, StuckWorkflowRun[]>();
  for (const r of stuck) {
    const k = `${r.branch}\u0000${r.workflow}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  for (const g of groups.values()) {
    g.sort((a, b) => Date.parse(b.since) - Date.parse(a.since));
    for (const old of g.slice(1))
      old.cancelReason = "同じブランチ・ワークフローにもっと新しい待ちがある";
  }
  for (const r of stuck)
    if (!r.cancelReason && r.prRef && !openPrRefs.has(r.prRef))
      r.cancelReason = "Hub で open でない (マージ・クローズ済みの) PR のブランチ";
  return stuck.sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
}

/** Hub に status: active で登録された各リポジトリの、走り出さない workflow run (状態ごとに1回、1リポジトリあたり4回。待ちがあれば走っている run を1回) */
export async function stuckWorkflowRunsOfProjects(
  caps: Caps,
  hubUrl: string,
  openPrRefs: ReadonlySet<string>,
  now: number,
): Promise<StuckWorkflowRun[]> {
  const projects = (
    (await hubGet(caps.fetch, hubUrl, "/v1/projects").catch(() => null)) as {
      items?: { repo?: string; status?: string }[];
    } | null
  )?.items;
  const out: StuckWorkflowRun[] = [];
  for (const p of projects ?? []) {
    if (!p.repo || (p.status && p.status !== "active")) continue;
    const seen = new Map<number, WorkflowRunLike>();
    for (const status of QUEUED_STATUSES) {
      const r = await ghJson<{ workflow_runs?: WorkflowRunLike[] }>(
        caps,
        `repos/${p.repo}/actions/runs?status=${status}&per_page=50`,
      );
      for (const run of r?.workflow_runs ?? [])
        seen.set(run.id, { ...run, status: run.status ?? status });
    }
    const stuck = stuckWorkflowRuns(p.repo, [...seen.values()], openPrRefs, now);
    if (stuck.length === 0) continue;
    const running = await ghJson<{ workflow_runs?: WorkflowRunLike[] }>(
      caps,
      `repos/${p.repo}/actions/runs?status=in_progress&per_page=20`,
    );
    const busy = running !== null && runnersBusy(running.workflow_runs ?? [], now);
    // 順番待ちでも、古い重複やマージ済みの PR の待ちは取り消しの候補として出す
    out.push(...(busy ? stuck.filter((r) => r.cancelReason) : stuck));
  }
  return out;
}

/** 起こしの文。待ちと取り消しの候補を分けて並べる */
export function workflowRunText(runs: readonly StuckWorkflowRun[]): string {
  const line = (r: StuckWorkflowRun): string =>
    `${r.repo} ${r.branch} ${r.workflow} run ${r.id}（${r.status}、待ち始め ${r.since}）`;
  const cancel = runs.filter((r) => r.cancelReason);
  const wait = runs.filter((r) => !r.cancelReason);
  const parts = [`GitHub Actions の実行が15分以上走り出しません（${runs.length} 件）`];
  if (wait.length > 0) parts.push(`待ち：${wait.map(line).join("、")}`);
  if (cancel.length > 0)
    parts.push(`取り消しの候補：${cancel.map((r) => `${line(r)} [${r.cancelReason}]`).join("、")}`);
  parts.push("枠 (concurrency) を握っていないか確かめ、古いものは取り消す");
  return parts.join("。");
}

/** workflow の有無を覚えておく長さ。workflow が足されるのはまれなので、1リポジトリにつき1日1回だけ問う */
export const REPO_CI_CACHE_MS = 24 * 60 * 60_000;

/** リポジトリに GitHub Actions の workflow があるか。無いリポジトリの PR には CI の結果が来ないので、CI を走らせる知らせを出さない */
export async function repoHasCi(
  caps: Caps,
  repo: string,
  now: number,
  cache: Record<string, { has: boolean; at: number }>,
): Promise<boolean> {
  const hit = cache[repo];
  if (hit && now - hit.at < REPO_CI_CACHE_MS) return hit.has;
  const res = await ghJson<{ total_count?: number }>(
    caps,
    `repos/${repo}/actions/workflows?per_page=1`,
  );
  // 問えなかったときは CI があるものとして扱い、知らせを落とさない
  if (!res) return true;
  const has = (res.total_count ?? 0) > 0;
  cache[repo] = { has, at: now };
  return has;
}
