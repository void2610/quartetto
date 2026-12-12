// デプロイ待ちの関門の git 側。コミットがどの面 (hub / console) を変えたかと、
// デプロイした版に待ちコミットが含まれるかは、git を持つ mod が決めて Hub に渡す
// (docs/design/task-state.md 2.3)。面とパスの対応は core の pure/deploy.ts が正本
import { normalizeArtifactKind } from "@quartetto/core/pure/deliverable";
import {
  DEPLOY_SURFACES,
  type DeploySurface,
  deploySurfaceLabel,
  surfacesForPaths,
} from "@quartetto/core/pure/deploy";
import type { Caps, ProcessRun } from "./caps.js";
import { parseCommitUrl } from "./executors/verify.js";
import { hubGet, hubPost, hubPut } from "./hub-client.js";

export const QUARTETTO_REPO = "sample-team/quartetto";

export interface DeployClassification {
  sha: string;
  /** 判定できなかったら null。Hub の関門では両面待ちとして扱う (fail-closed) */
  surfaces: DeploySurface[] | null;
}

async function git(
  processRun: ProcessRun,
  root: string,
  args: string[],
): Promise<{ exitCode: number; stdout: string } | null> {
  return processRun(["git", "-C", root, ...args]).catch(() => null);
}

/**
 * quartetto のコミットの URL なら、変えたファイルのパスから面を判定する。
 * ほかのリポジトリのコミットと、コミットでない ref は null (対象外)。
 * 手元の clone に無い sha は origin/main を取ってから判定し、それでも読めなければ surfaces: null
 */
export async function classifyCommit(
  processRun: ProcessRun,
  root: string | null,
  ref: string,
): Promise<DeployClassification | null> {
  const parsed = parseCommitUrl(ref);
  if (!parsed) return null;
  if (`${parsed.owner}/${parsed.repo}`.toLowerCase() !== QUARTETTO_REPO) return null;
  if (!root) return { sha: parsed.sha, surfaces: null };
  let resolved = await git(processRun, root, ["rev-parse", "--verify", `${parsed.sha}^{commit}`]);
  if (!resolved || resolved.exitCode !== 0) {
    await git(processRun, root, ["fetch", "-q", "origin", "main"]);
    resolved = await git(processRun, root, ["rev-parse", "--verify", `${parsed.sha}^{commit}`]);
  }
  if (!resolved || resolved.exitCode !== 0) return { sha: parsed.sha, surfaces: null };
  const sha = resolved.stdout.trim().toLowerCase();
  const diff = await git(processRun, root, [
    "diff-tree",
    "--no-commit-id",
    "--name-only",
    "-r",
    "-m",
    "--first-parent",
    sha,
  ]);
  if (!diff || diff.exitCode !== 0) return { sha, surfaces: null };
  const paths = diff.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return { sha, surfaces: surfacesForPaths(paths) };
}

/**
 * 成果物の登録に付ける data。quartetto のコミットなら面の判定を data.deploy に足し、
 * それ以外は渡された data をそのまま返す
 */
export async function artifactDataWithDeploy(
  processRun: ProcessRun,
  root: string | null,
  kind: string,
  ref: string,
  data?: Record<string, unknown>,
): Promise<Record<string, unknown> | undefined> {
  if (normalizeArtifactKind(kind, ref) !== "commit") return data;
  const deploy = await classifyCommit(processRun, root, ref);
  if (!deploy) return data;
  return { ...(data ?? {}), deploy };
}

export interface DeployWaitingCommit {
  sha: string;
  surfaces: DeploySurface[];
  unclassified?: boolean;
}

export interface DeployWaitingTask {
  task_id: string;
  title: string;
  surfaces: DeploySurface[];
  commits: DeployWaitingCommit[];
}

interface DeploysResponse {
  deployed?: Partial<Record<DeploySurface, { sha: string; at: string }>>;
  waiting?: DeployWaitingTask[];
}

/** デプロイ待ちのタスクを題と面で出す1行 */
export function deployWaitingText(waiting: readonly DeployWaitingTask[]): string {
  return waiting
    .map(
      (task) => `「${task.title}」(${task.surfaces.map((s) => deploySurfaceLabel(s)).join("・")})`,
    )
    .join("、");
}

export async function fetchDeployWaiting(caps: Caps, hubUrl: string): Promise<DeployWaitingTask[]> {
  const out = (await hubGet(caps.fetch, hubUrl, "/v1/deploys").catch(
    () => null,
  )) as DeploysResponse | null;
  return out?.waiting ?? [];
}

async function isAncestor(
  processRun: ProcessRun,
  root: string,
  sha: string,
  target: string,
): Promise<boolean> {
  let r = await git(processRun, root, ["merge-base", "--is-ancestor", sha, target]);
  if (r && r.exitCode > 1) {
    await git(processRun, root, ["fetch", "-q", "origin", "main"]);
    r = await git(processRun, root, ["merge-base", "--is-ancestor", sha, target]);
  }
  return r?.exitCode === 0;
}

/**
 * 手元の deployed.json と Hub のデプロイの記録を突き合わせ、差があれば Hub へ送る。
 * 含むコミットは待ちコミットとの祖先判定で決める。判定できなかったコミットは分類し直す。
 * 戻り値は同期の後のデプロイ待ち (起こしに出す分)
 */
export async function syncDeployments(
  caps: Caps,
  hubUrl: string,
  root: string,
  deployedLocal: Record<string, string>,
): Promise<DeployWaitingTask[]> {
  const out = (await hubGet(caps.fetch, hubUrl, "/v1/deploys").catch(
    () => null,
  )) as DeploysResponse | null;
  if (!out) return [];
  let waiting = out.waiting ?? [];

  // 面の判定ができなかったコミットを分類し直す。判定できれば成果物を上書きし、Hub が決め直す
  let reclassified = false;
  for (const task of waiting) {
    for (const commit of task.commits) {
      if (!commit.unclassified) continue;
      const ref = `https://github.com/${QUARTETTO_REPO}/commit/${commit.sha}`;
      const deploy = await classifyCommit(caps.processRun, root, ref);
      if (!deploy || deploy.surfaces === null) continue;
      const ok = await hubPut(caps.fetch, hubUrl, "/v1/artifacts", {
        kind: "commit",
        ref,
        task_id: task.task_id,
        data: { deploy },
      }).then(
        () => true,
        () => false,
      );
      if (ok) reclassified = true;
    }
  }
  if (reclassified) waiting = await fetchDeployWaiting(caps, hubUrl);

  let posted = false;
  for (const surface of DEPLOY_SURFACES) {
    const localSha = deployedLocal[surface.name];
    const hubSha = out.deployed?.[surface.name]?.sha;
    // Hub の記録のほうが新しい (別の場所でデプロイした) ときは、手元の古い版で上書きしない
    const localIsOlder =
      localSha && hubSha && localSha !== hubSha
        ? await isAncestor(caps.processRun, root, localSha, hubSha)
        : false;
    const targetSha = localIsOlder ? hubSha : (localSha ?? hubSha);
    if (!targetSha) continue;
    const includes: string[] = [];
    for (const task of waiting) {
      for (const commit of task.commits) {
        if (!commit.surfaces.includes(surface.name)) continue;
        if (await isAncestor(caps.processRun, root, commit.sha, targetSha)) {
          includes.push(commit.sha);
        }
      }
    }
    const shaChanged = !localIsOlder && localSha !== undefined && localSha !== hubSha;
    if (!shaChanged && includes.length === 0) continue;
    const ok = await hubPost(caps.fetch, hubUrl, "/v1/deploys", {
      surface: surface.name,
      sha: targetSha,
      includes,
    }).then(
      () => true,
      () => false,
    );
    if (ok) posted = true;
  }
  return posted ? fetchDeployWaiting(caps, hubUrl) : waiting;
}
