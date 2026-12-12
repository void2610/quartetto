// デプロイ待ちの関門の git 側。コミットがどの面 (hub / console) を変えたかと、
// デプロイした版に待ちコミットが含まれるかは、git を持つ mod が決めて Hub に渡す
// (docs/design/task-state.md 2.3)。面とパスの対応は core の pure/deploy.ts が正本
import { normalizeArtifactKind } from "@quartetto/core/pure/deliverable";
import { type DeploySurface, surfacesForPaths } from "@quartetto/core/pure/deploy";
import type { ProcessRun } from "./caps.js";
import { parseCommitUrl } from "./executors/verify.js";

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
