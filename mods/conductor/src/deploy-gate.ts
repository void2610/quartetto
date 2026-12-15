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
import { parseCommitUrl } from "./adapters/verify.js";
import type { Caps, HubFetch, ProcessRun } from "./caps.js";
import { hubGet, hubPost, hubPut } from "./hub-client.js";
import { operationRepository } from "./state.js";

export interface DeployClassification {
  sha: string;
  /** 判定できなかったら null。Hub の関門では両面待ちとして扱う (fail-closed) */
  surfaces: DeploySurface[] | null;
  /** 本番のデプロイの記録にすでに含まれる面 (記録の sha 自身か、その祖先)。無ければ付けない */
  satisfied?: DeploySurface[];
}

interface DeploysResponse {
  deployed?: Partial<Record<DeploySurface, { sha: string; at: string }>>;
  waiting?: DeployWaitingTask[];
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
  if (`${parsed.owner}/${parsed.repo}`.toLowerCase() !== operationRepository()) return null;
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

/** 祖先なら true、祖先でなければ false、判定できなければ null */
async function isAncestorState(
  processRun: ProcessRun,
  root: string,
  sha: string,
  target: string,
): Promise<boolean | null> {
  let r = await git(processRun, root, ["merge-base", "--is-ancestor", sha, target]);
  if (r && r.exitCode > 1) {
    await git(processRun, root, ["fetch", "-q", "origin", "main"]);
    r = await git(processRun, root, ["merge-base", "--is-ancestor", sha, target]);
  }
  if (r && r.exitCode > 1) {
    // 載せ直し前のコミットは main の取得では来ないため、sha そのものを取って判定できるようにする
    for (const ref of [sha, target]) {
      if (/^[0-9a-f]{7,40}$/i.test(ref))
        await git(processRun, root, ["fetch", "-q", "origin", ref]);
    }
    r = await git(processRun, root, ["merge-base", "--is-ancestor", sha, target]);
  }
  if (!r || r.exitCode > 1) return null;
  return r.exitCode === 0;
}

async function isAncestor(
  processRun: ProcessRun,
  root: string,
  sha: string,
  target: string,
): Promise<boolean> {
  return (await isAncestorState(processRun, root, sha, target)) === true;
}

/**
 * 分類したコミットが、面ごとの本番のデプロイの記録にすでに含まれる面。
 * 記録の sha 自身か、その祖先なら含まれる。判定できなければ含めない (fail-closed。
 * 待ちに入っても syncDeployments の祖先判定で解ける)
 */
async function satisfiedSurfaces(
  processRun: ProcessRun,
  root: string,
  deploy: DeployClassification,
  deployed: DeploysResponse["deployed"],
): Promise<DeploySurface[]> {
  if (!deploy.surfaces || deploy.surfaces.length === 0 || !deployed) return [];
  const satisfied: DeploySurface[] = [];
  for (const surface of deploy.surfaces) {
    const deployedSha = deployed[surface]?.sha;
    if (!deployedSha) continue;
    if (
      deploy.sha.toLowerCase() === deployedSha.toLowerCase() ||
      (await isAncestor(processRun, root, deploy.sha, deployedSha))
    ) {
      satisfied.push(surface);
    }
  }
  return satisfied;
}

/**
 * 成果物の登録に付ける data。quartetto のコミットなら面の判定を data.deploy に足し、
 * それ以外は渡された data をそのまま返す。
 * Hub が渡されれば、本番のデプロイの記録と突き合わせて、すでに含まれる面を
 * data.deploy.satisfied に書く。デプロイ済みの版やその祖先を後から付けても
 * デプロイ待ちに入らないようにするため (Hub は git を持たないので祖先判定はここでする)
 */
export async function artifactDataWithDeploy(
  processRun: ProcessRun,
  root: string | null,
  kind: string,
  ref: string,
  data?: Record<string, unknown>,
  hub?: { fetch: HubFetch; url: string },
): Promise<Record<string, unknown> | undefined> {
  if (normalizeArtifactKind(kind, ref) !== "commit") return data;
  const deploy = await classifyCommit(processRun, root, ref);
  if (!deploy) return data;
  if (hub && root && deploy.surfaces && deploy.surfaces.length > 0) {
    const out = (await hubGet(hub.fetch, hub.url, "/v1/deploys").catch(
      () => null,
    )) as DeploysResponse | null;
    const satisfied = await satisfiedSurfaces(processRun, root, deploy, out?.deployed);
    if (satisfied.length > 0) deploy.satisfied = satisfied;
  }
  return { ...(data ?? {}), deploy };
}

export interface LeaseCommitArtifact {
  kind: string;
  ref: string;
  lease_id?: string | null;
  state?: string | null;
  data?: Record<string, unknown> | null;
  created_at?: string | null;
}

function commitShaOf(item: LeaseCommitArtifact): string | null {
  const deploy = item.data?.deploy as Record<string, unknown> | undefined;
  if (typeof deploy?.sha === "string" && deploy.sha) return deploy.sha.toLowerCase();
  const parsed = parseCommitUrl(item.ref);
  return parsed && `${parsed.owner}/${parsed.repo}`.toLowerCase() === operationRepository()
    ? parsed.sha
    : null;
}

/** 置き換わりの見直しが決められなかった・登録できなかった分。黙って捨てず起こしに出す */
export interface SupersedeFailure {
  task_id: string;
  sha: string;
  reason: string;
}

export type SupersedeFailureReporter = (failure: SupersedeFailure) => void;

/** main に入ったコミットが後から登録されたら、main に無い前のコミットは置き換わったものとして外す */
async function supersedeCommitsReplacedOnMain(
  processRun: ProcessRun,
  root: string,
  hub: { fetch: HubFetch; url: string },
  taskId: string,
  items: readonly LeaseCommitArtifact[],
  keepShas: readonly string[] = [],
  reportFailure?: SupersedeFailureReporter,
): Promise<boolean> {
  const commits = items.flatMap((item) => {
    if (item.kind !== "commit" || item.state === "superseded" || !item.created_at) return [];
    const sha = commitShaOf(item);
    return sha ? [{ item, sha, createdAt: item.created_at }] : [];
  });
  const hasLaterPair = commits.some((old) =>
    commits.some((later) => later.sha !== old.sha && later.createdAt > old.createdAt),
  );
  if (!hasLaterPair) return false;
  // 手元の origin/main が古いと main 入りを祖先でないと誤るため、判定の前に取り直す
  await git(processRun, root, ["fetch", "-q", "origin", "main"]);
  const onMain = new Map<string, boolean | null>();
  for (const commit of commits) {
    if (!onMain.has(commit.sha)) {
      onMain.set(commit.sha, await isAncestorState(processRun, root, commit.sha, "origin/main"));
    }
  }
  let superseded = false;
  for (const old of commits) {
    if (keepShas.some((keep) => old.sha.startsWith(keep) || keep.startsWith(old.sha))) continue;
    const later = commits.filter(
      (commit) => commit.sha !== old.sha && commit.createdAt > old.createdAt,
    );
    if (later.length === 0) continue;
    const oldOnMain = onMain.get(old.sha);
    // main に入っている前のコミットは置き換わりでないので触らない
    if (oldOnMain === true) continue;
    if (oldOnMain === null) {
      // 置き換わりの相手が居るか決められないときだけ、黙って残さず知らせる
      if (later.some((commit) => onMain.get(commit.sha) !== false)) {
        reportFailure?.({
          task_id: taskId,
          sha: old.sha,
          reason: `コミット ${old.sha} が origin/main に含まれるか判定できませんでした`,
        });
      }
      continue;
    }
    if (!later.some((commit) => onMain.get(commit.sha) === true)) {
      const undecided = later.find((commit) => onMain.get(commit.sha) === null);
      if (undecided) {
        reportFailure?.({
          task_id: taskId,
          sha: old.sha,
          reason: `後から登録されたコミット ${undecided.sha} が origin/main に含まれるか判定できませんでした`,
        });
      }
      continue;
    }
    try {
      await hubPut(hub.fetch, hub.url, "/v1/artifacts", {
        kind: "commit",
        ref: old.item.ref,
        task_id: taskId,
        ...(old.item.lease_id ? { lease_id: old.item.lease_id } : {}),
        state: "superseded",
      });
      superseded = true;
    } catch (err) {
      reportFailure?.({
        task_id: taskId,
        sha: old.sha,
        reason: `superseded の登録に失敗しました: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
  return superseded;
}

/** 載せ直しで置き換わった前のコミットは main に入らないので、祖先でないものだけ superseded にする */
export async function supersedeReplacedCommits(
  processRun: ProcessRun,
  root: string | null,
  hub: { fetch: HubFetch; url: string },
  leaseId: string,
  taskId: string | null,
  newRefs: readonly string[],
  known?: readonly LeaseCommitArtifact[],
): Promise<void> {
  if (!root || !taskId) return;
  const newShas = newRefs
    .map((ref) => parseCommitUrl(ref))
    .filter(
      (p): p is NonNullable<typeof p> =>
        p !== null && `${p.owner}/${p.repo}`.toLowerCase() === operationRepository(),
    )
    .map((p) => p.sha);
  if (newShas.length === 0) return;
  const items =
    known ??
    (
      (await hubGet(hub.fetch, hub.url, "/v1/artifacts", {
        task_id: taskId,
        limit: "200",
      }).catch(() => null)) as { items?: LeaseCommitArtifact[] } | null
    )?.items ??
    [];
  const handledShas: string[] = [...newShas];
  for (const item of items) {
    if (item.kind !== "commit" || item.lease_id !== leaseId) continue;
    const sha = commitShaOf(item);
    if (!sha) continue;
    if (item.state === "superseded") {
      // 報告がそのコミット自体を持ってきたら、いまの版として待ちに戻す
      if (newShas.some((newSha) => sha.startsWith(newSha) || newSha.startsWith(sha))) {
        await hubPut(hub.fetch, hub.url, "/v1/artifacts", {
          kind: "commit",
          ref: item.ref,
          task_id: taskId,
          lease_id: leaseId,
          state: null,
        }).catch(() => undefined);
      }
      continue;
    }
    let replaced = true;
    for (const newSha of newShas) {
      const ancestor = await isAncestorState(processRun, root, sha, newSha);
      // 祖先か判定できないものは残す。積み上げを置き換えたと誤らないため
      if (ancestor !== false) {
        replaced = false;
        break;
      }
    }
    if (!replaced) continue;
    handledShas.push(sha);
    await hubPut(hub.fetch, hub.url, "/v1/artifacts", {
      kind: "commit",
      ref: item.ref,
      task_id: taskId,
      lease_id: leaseId,
      state: "superseded",
    }).catch(() => undefined);
  }
  await supersedeCommitsReplacedOnMain(processRun, root, hub, taskId, items, handledShas);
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
  reportFailure?: SupersedeFailureReporter,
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
      const ref = `https://github.com/${operationRepository()}/commit/${commit.sha}`;
      const deploy = await classifyCommit(caps.processRun, root, ref);
      if (!deploy || deploy.surfaces === null) continue;
      const satisfied = await satisfiedSurfaces(caps.processRun, root, deploy, out.deployed);
      if (satisfied.length > 0) deploy.satisfied = satisfied;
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

  // 登録の時点で拾い損ねた置き換わりも、待ちの見直しで外せるようにする
  let superseded = false;
  for (const task of waiting) {
    if (!task.commits.some((commit) => commit.surfaces.length > 0)) continue;
    const items = (
      (await hubGet(caps.fetch, hubUrl, "/v1/artifacts", {
        task_id: task.task_id,
        limit: "200",
      }).catch(() => null)) as { items?: LeaseCommitArtifact[] } | null
    )?.items;
    if (!items) continue;
    if (
      await supersedeCommitsReplacedOnMain(
        caps.processRun,
        root,
        { fetch: caps.fetch, url: hubUrl },
        task.task_id,
        items,
        [],
        reportFailure,
      )
    ) {
      superseded = true;
    }
  }
  if (superseded) waiting = await fetchDeployWaiting(caps, hubUrl);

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
        // 面が空なのに待ちに残っているコミットも候補に入れる。面がすべて済んだタスクが
        // 決め直しの機会を逃して詰まらないよう、記録の再送で Hub に決め直させるため
        if (commit.surfaces.length > 0 && !commit.surfaces.includes(surface.name)) continue;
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
