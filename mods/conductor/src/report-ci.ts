// 報告の受け取りの CI 関門 (docs/design/ci-verify.md、conductor-wake.md の EX-05)。
// Worker が済みの報告でコミットを出したら、finished で返す前にそのコミットの CI verify を
// push の関門 (G-11) と同じ runCiVerify で始め、Hub の記録を見る。
// pending は working、failed は落ちた job と出力の末尾つきの needs_input、
// 始められない・読めないときは受け取りを止めず finished に理由を添える。
// 差し戻しは Conductor が決めるため、ここから Worker へは送らない。
import { normalizeArtifactKind } from "@quartetto/core/pure/deliverable";
import type { ExecStatus, LeaseWithContext } from "@quartetto/core/pure/worker";
import { commitShaOf, parseCommitUrl, parseRepoFull } from "./adapters/verify.js";
import type { Caps, ProcessRun } from "./caps.js";
import { operationRepository } from "./state.js";
import { type VerifyResult, runCiVerify, verifyBranchForSha } from "./verify-ci.js";

/** CI の結果を sha ごとに覚える。同じ sha の CI は始め直さず、決まった結果をそのまま返す */
export type ReportCiOutcome =
  | { kind: "passed" }
  | { kind: "failed"; questions: string[] }
  | { kind: "unavailable"; note: string };

export interface ReportCiCache {
  /** runCiVerify に渡す、sha ごとに一時ブランチを push した時刻 */
  started: Map<string, number>;
  decided: Map<string, ReportCiOutcome>;
  /** lease と報告のコミットから決めた CI の対象。報告の後にブランチが進んでも対象を変えない */
  targets: Map<string, string>;
}

export function newReportCiCache(): ReportCiCache {
  return { started: new Map(), decided: new Map(), targets: new Map() };
}

const sharedCache = newReportCiCache();

/** テスト用: 覚えた CI の結果を忘れる */
export function clearReportCiCache(): void {
  sharedCache.started.clear();
  sharedCache.decided.clear();
  sharedCache.targets.clear();
}

export interface ReportCiDeps {
  /** push の関門と同じ CI の始め方。テストでは代役を渡して開始の回数を数える */
  runVerify?: (sha: string, cwd: string | undefined) => Promise<VerifyResult>;
  cache?: ReportCiCache;
}

type FinishedStatus = Extract<ExecStatus, { state: "finished" }>;
/** finished に CI の注記を添えた形。qt_exec_status の結果にそのまま出る */
export type GatedStatus = ExecStatus | (FinishedStatus & { note: string });

const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/;

/** このプロジェクトが CI verify を使うか。push の関門が verify/<sha> を流すのと同じ条件 */
export function projectUsesCiVerify(project: LeaseWithContext["project"]): boolean {
  const repo = parseRepoFull(project.repo);
  return repo !== null && `${repo.owner}/${repo.repo}`.toLowerCase() === operationRepository();
}

/** 報告のコミットのうち、このプロジェクトのリポジトリのもの (sha の並び。別のリポジトリは除く) */
export function reportedCommitShas(
  project: LeaseWithContext["project"],
  report: FinishedStatus["report"],
): string[] {
  const repo = parseRepoFull(project.repo);
  const shas: string[] = [];
  for (const artifact of report.artifacts ?? []) {
    if (normalizeArtifactKind(artifact.kind, artifact.ref) !== "commit") continue;
    const url = parseCommitUrl(artifact.ref);
    if (
      url &&
      repo &&
      (url.owner.toLowerCase() !== repo.owner.toLowerCase() ||
        url.repo.toLowerCase() !== repo.repo.toLowerCase())
    ) {
      continue;
    }
    const sha = commitShaOf(artifact.ref);
    if (sha && !shas.includes(sha)) shas.push(sha);
  }
  return shas;
}

async function git(
  run: ProcessRun,
  cwd: string | undefined,
  argv: string[],
): Promise<{ exitCode: number; stdout: string; stderr: string } | null> {
  return run(argv, cwd ? { cwd } : {}).catch(() => null);
}

/**
 * CI を見るコミットを決める。報告のブランチの先頭が報告のコミットを含むならその先頭、
 * 含まない・読めないときは報告のコミット (複数あれば最後のもの)。
 * 先頭のオブジェクトが手元に無いと CI を始められないため、先に fetch する
 */
export async function reportCiTargetSha(
  run: ProcessRun,
  cwd: string | undefined,
  branch: string | null,
  reported: readonly string[],
): Promise<string> {
  const fallback = reported[reported.length - 1] as string;
  if (!cwd) return fallback;
  const validBranch = branch && BRANCH_RE.test(branch) && !branch.includes("..") ? branch : null;
  const fetched = await git(run, cwd, [
    "git",
    "fetch",
    "--no-tags",
    "origin",
    validBranch ?? fallback,
  ]);
  if (!fetched || fetched.exitCode !== 0 || !validBranch) return fallback;
  const head = await git(run, cwd, [
    "git",
    "rev-parse",
    "--verify",
    "--quiet",
    "FETCH_HEAD^{commit}",
  ]);
  const headSha = head?.exitCode === 0 ? head.stdout.trim().toLowerCase() : "";
  if (!FULL_SHA_RE.test(headSha)) return fallback;
  if (reported.includes(headSha)) return headSha;
  for (const sha of reported) {
    const ancestor = await git(run, cwd, ["git", "merge-base", "--is-ancestor", sha, headSha]);
    if (ancestor?.exitCode === 0) return headSha;
  }
  return fallback;
}

/** gh run view --log-failed の出力を job ごとに分け、各 job の末尾30行にする */
export function failedJobTails(log: string): { job: string; tail: string }[] {
  const byJob = new Map<string, string[]>();
  for (const raw of log.split("\n")) {
    const line = raw.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "");
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const job = parts.length >= 3 ? (parts[0] as string).trim() : "";
    const body = parts.length >= 3 ? parts.slice(2).join("\t") : line;
    // 先頭の時刻 (2026-12-12T00:00:00.0000000Z) は落として本文だけ残す
    const text = body.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/, "");
    const key = job || "verify";
    const lines = byJob.get(key) ?? [];
    lines.push(text);
    byJob.set(key, lines);
  }
  return [...byJob.entries()].map(([job, lines]) => ({
    job,
    tail: lines.slice(-30).join("\n"),
  }));
}

interface GhRun {
  databaseId?: unknown;
  headSha?: unknown;
  conclusion?: unknown;
}

/**
 * 落ちた job の名前と出力の末尾を、Conductor の台の gh から取る。
 * gh で読めなければ Hub の記録の段と末尾で1件返す
 */
export async function failedCiQuestions(
  run: ProcessRun,
  cwd: string | undefined,
  repo: string,
  sha: string,
  result: VerifyResult,
): Promise<string[]> {
  const fallback = [
    `報告のコミット ${sha} の CI が job「${result.stage || "verify"}」で失敗しました。出力の末尾:\n${result.tail || "(出力の末尾は Hub の記録にありません)"}`,
  ];
  const init = cwd ? { cwd } : {};
  const listed = await run(
    [
      "gh",
      "run",
      "list",
      "-R",
      repo,
      "--branch",
      verifyBranchForSha(sha),
      "--commit",
      sha,
      "--json",
      "databaseId,headSha,conclusion",
      "--limit",
      "10",
    ],
    init,
  ).catch(() => null);
  if (!listed || listed.exitCode !== 0) return fallback;
  let runs: GhRun[] = [];
  try {
    const parsed = JSON.parse(listed.stdout) as unknown;
    if (Array.isArray(parsed)) runs = parsed as GhRun[];
  } catch {
    return fallback;
  }
  const target =
    runs.find((r) => r.headSha === sha && r.conclusion === "failure") ??
    runs.find((r) => r.headSha === sha);
  const runId = typeof target?.databaseId === "number" ? target.databaseId : null;
  if (runId === null) return fallback;

  const [jobsOut, logOut] = await Promise.all([
    run(["gh", "run", "view", String(runId), "-R", repo, "--json", "jobs"], init).catch(() => null),
    run(["gh", "run", "view", String(runId), "-R", repo, "--log-failed"], init).catch(() => null),
  ]);
  const failedJobs: string[] = [];
  if (jobsOut?.exitCode === 0) {
    try {
      const parsed = JSON.parse(jobsOut.stdout) as { jobs?: unknown };
      if (Array.isArray(parsed.jobs)) {
        for (const job of parsed.jobs as { name?: unknown; conclusion?: unknown }[]) {
          if (
            typeof job.name === "string" &&
            typeof job.conclusion === "string" &&
            job.conclusion !== "success" &&
            job.conclusion !== "skipped"
          ) {
            failedJobs.push(job.name);
          }
        }
      }
    } catch {
      // job の一覧が読めなくても、ログの job 名で出す
    }
  }
  const tails = logOut?.exitCode === 0 && logOut.stdout.trim() ? failedJobTails(logOut.stdout) : [];
  const names = failedJobs.length > 0 ? failedJobs : tails.map((t) => t.job);
  if (names.length === 0) return fallback;
  return names.map((job) => {
    const tail =
      tails.find((t) => t.job === job)?.tail ?? (result.stage === job ? result.tail : "") ?? "";
    return `報告のコミット ${sha} の CI が job「${job}」で失敗しました。出力の末尾:\n${tail || "(出力の末尾を gh から読めませんでした)"}`;
  });
}

/**
 * 済みの報告を CI の結果で止める。対象でない報告 (コミットが無い・CI を使わない
 * プロジェクト・済みでない報告) はそのまま返す
 */
export async function gateFinishedReport(
  caps: Caps,
  hubUrl: string,
  ctx: LeaseWithContext,
  status: ExecStatus,
  deps: ReportCiDeps = {},
): Promise<GatedStatus> {
  if (status.state !== "finished" || status.report.status !== "done") return status;
  if (!projectUsesCiVerify(ctx.project)) return status;
  const reported = reportedCommitShas(ctx.project, status.report);
  if (reported.length === 0) return status;

  const cache = deps.cache ?? sharedCache;
  const cwd = caps.sessionRoot?.() ?? undefined;
  const branch =
    status.report.branch ??
    (typeof ctx.lease.external_ref?.brief_branch === "string"
      ? ctx.lease.external_ref.brief_branch
      : null);
  const targetKey = `${ctx.lease.id}:${branch ?? ""}:${reported.join(",")}`;
  let sha = cache.targets.get(targetKey);
  if (!sha) {
    sha = await reportCiTargetSha(caps.processRun, cwd, branch, reported);
    cache.targets.set(targetKey, sha);
  }

  const decided = cache.decided.get(sha);
  if (decided) return applyOutcome(status, decided);

  const runVerify =
    deps.runVerify ??
    ((target: string, dir: string | undefined) =>
      runCiVerify({
        run: caps.processRun,
        fetch: caps.fetch,
        hubUrl,
        cwd: dir,
        started: cache.started,
        rev: target,
        sha: FULL_SHA_RE.test(target) ? target : undefined,
      }));

  let result: VerifyResult;
  try {
    result = await runVerify(sha, cwd);
  } catch (err) {
    result = {
      ok: false,
      stage: "準備",
      tail: "",
      refusal: `CI verify を始められませんでした (${err instanceof Error ? err.message : String(err)})`,
    };
  }

  if (result.ok) {
    cache.decided.set(sha, { kind: "passed" });
    return status;
  }
  if (!result.refusal) {
    const questions = await failedCiQuestions(
      caps.processRun,
      cwd,
      operationRepository(),
      sha,
      result,
    );
    cache.decided.set(sha, { kind: "failed", questions });
    return { state: "needs_input", questions };
  }
  if (result.stage === "開始" || result.stage === "走行中") {
    return { state: "working", note: `報告のコミット ${sha} の CI を待っています` };
  }
  const note = `CI を確かめられなかった：${result.refusal}${result.tail ? `\n${result.tail}` : ""}`;
  cache.decided.set(sha, { kind: "unavailable", note });
  return { ...status, note };
}

function applyOutcome(status: FinishedStatus, outcome: ReportCiOutcome): GatedStatus {
  if (outcome.kind === "passed") return status;
  if (outcome.kind === "failed") return { state: "needs_input", questions: outcome.questions };
  return { ...status, note: outcome.note };
}
