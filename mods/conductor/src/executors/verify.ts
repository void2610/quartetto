// EX-05: 契約は実行先の外でも検証する。qt-report を core のスキーマで検証し、
// PR が GitHub に存在すること、報告のブランチが指示書の QT-BRANCH と一致し、
// PR の head がそのブランチであることを確かめる (FIX-22)。
// 報告のブランチが `<QT-BRANCH>-` で始まる別名も受け入れる。前の段のコミットが
// main に入って元の作業ブランチへ早送りで押せないとき、Worker は main の上に
// 作り直して別名へ押すのが正しい振る舞いのため。受け入れたら exec-tools が
// lease の brief_branch をその名前に更新する。
// FIX-26: QT-PR: none では PR の照合をやめ、報告のコミットが QT-BRANCH に実在することを確かめる。
// 報告のコミットの URL がプロジェクトとは別のリポジトリを指すときは、そのリポジトリの
// 既定のブランチから辿れるかで確かめる (別のリポジトリの main へ直接 push した報告を通すため)。
// FIX-36: repo が無いプロジェクトでは GitHub を見ず、コミットが作業フォルダに実在することを確かめる。
// FIX-32 (4): GitHub の MCP が無いローカルの Conductor では gh で確かめる (github.ts)。
import { normalizeArtifactKind } from "@quartetto/core/pure/deliverable";
import {
  type ExecStatus,
  type LeaseWithContext,
  requireBranchPolicy,
} from "@quartetto/core/pure/executor";
import { extractQtReportRaw, parseQtReport, validateQtReport } from "@quartetto/core/pure/report";
import type { ProcessRun, ToolCall } from "../caps.js";
import { state } from "../state.js";
import { type GithubReader, createGithubReader } from "./github.js";

/** project.repo (URL でも owner/repo でも) から owner と repo を取る */
export function parseRepoFull(
  repo: string | null | undefined,
): { owner: string; repo: string } | null {
  if (!repo) return null;
  const trimmed = repo.replace(/\/+$/, "").replace(/\.git$/, "");
  const parts = trimmed.split(/[/:]/).filter(Boolean);
  if (parts.length < 2) return null;
  return { owner: parts[parts.length - 2] as string, repo: parts[parts.length - 1] as string };
}

/** GitHub の API の上限で確かめられなかったこと。resetAt (ms) まで確かめを延ばす */
export interface RateLimited {
  rateLimitedUntil: number;
}

/** GitHub のコミットの URL を、指すリポジトリと sha にそろえる */
export function parseCommitUrl(ref: string): { owner: string; repo: string; sha: string } | null {
  const m = ref.match(
    /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/commit\/([0-9a-f]{4,64})(?:[/?#].*)?$/i,
  );
  return m?.[1] && m[2] && m[3] ? { owner: m[1], repo: m[2], sha: m[3].toLowerCase() } : null;
}

/** 報告のコミットを sha にそろえる。完了の関門が URL を求めるので、GitHub のコミットの URL も受け付ける */
export function commitShaOf(ref: string): string | null {
  const sha = parseCommitUrl(ref)?.sha ?? ref;
  return /^[0-9a-f]{4,64}$/i.test(sha) ? sha.toLowerCase() : null;
}

/** Diversion のコミットの URL (app.diversion.dev/repo/<repo>/commit/dv.commit.N) を repo とコミットにそろえる */
export function diversionCommitOf(ref: string): { repo: string; commit: string } | null {
  const m = ref.match(
    /^https:\/\/app\.diversion\.dev\/repo\/(dv\.repo\.[0-9a-f-]+)\/commit\/(dv\.commit\.\d+)(?:[/?#].*)?$/i,
  );
  return m?.[1] && m[2] ? { repo: m[1], commit: m[2] } : null;
}

/** base の先端から第一親をたどり、sha が base に実在するか確かめる (EX-05, FIX-26)。
 *  API の上限で読めないときは「無い」と決めず RateLimited を返す */
export async function commitExistsOnBase(
  github: GithubReader,
  owner: string,
  repo: string,
  base: string,
  sha: string,
): Promise<boolean | RateLimited> {
  try {
    const tip = await github.listCommits(owner, repo, base);
    if (!tip.found && tip.reason === "rate_limited") return { rateLimitedUntil: tip.resetAt };
    let current: string | undefined =
      tip.found && Array.isArray(tip.value)
        ? (tip.value[0] as { sha?: string } | undefined)?.sha
        : undefined;
    // 短い sha で書かれた報告も、先頭が合えば同じコミットとみなす
    const same = (c: string | undefined) =>
      !!c && (c === sha || (sha.length >= 7 && c.startsWith(sha)));
    for (let step = 0; step < 50 && current; step++) {
      if (same(current)) return true;
      const res = await github.getCommit(owner, repo, current);
      if (!res.found && res.reason === "rate_limited") return { rateLimitedUntil: res.resetAt };
      const commit = (res.found ? res.value : null) as { parents?: { sha?: string }[] } | null;
      current = commit?.parents?.[0]?.sha;
    }
    return same(current);
  } catch {
    return false;
  }
}

/** リポジトリの既定のブランチ名。読めなければ null (呼び元は HEAD で辿る)、上限なら RateLimited */
async function defaultBranchOf(
  github: GithubReader,
  owner: string,
  repo: string,
): Promise<string | RateLimited | null> {
  try {
    const res = await github.getRepository(owner, repo);
    if (!res.found && res.reason === "rate_limited") return { rateLimitedUntil: res.resetAt };
    const branch = (res.found ? res.value : null) as { default_branch?: unknown } | null;
    return typeof branch?.default_branch === "string" && branch.default_branch
      ? branch.default_branch
      : null;
  } catch {
    return null;
  }
}

interface PrRef {
  owner: string;
  repo: string;
  number: number;
}

export function parsePrRef(pr: string): PrRef | null {
  // Worker は PR を URL で書くこともあるので、GitHub の PR の URL も受け付ける
  const match =
    pr.trim().match(/^([^/\s]+)\/([^#\s]+)#(\d+)$/) ??
    pr.trim().match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#]\S*)?$/);
  if (!match) return null;
  return { owner: match[1] as string, repo: match[2] as string, number: Number(match[3]) };
}

/** 報告が無いことを示す文面。起床ループはこの文面を見て報告のやり直しを求める (FIX-11) */
export const NO_REPORT_MESSAGE =
  "最後の応答に有効な qt-report がありません。形式を確かめて報告し直してください";

/** 報告が読めなかった理由と、そのまま埋めて出せる JSON の形。「形式を確かめて」だけでは Worker が YAML などで出し直し続ける */
export function noReportQuestion(lastResponse: string, lease: LeaseWithContext): string {
  const raw = extractQtReportRaw(lastResponse);
  let reason = "```qt-report の囲みが見つかりません";
  if (raw !== null) {
    try {
      validateQtReport(JSON.parse(raw));
      reason = "囲みの中の JSON の項目が足りないか形が違います";
    } catch {
      reason = "囲みの中が、JSON としても「キー: 値」の行としても報告の形になっていません";
    }
  }
  const branch = lease.lease.external_ref?.brief_branch;
  const example = JSON.stringify({
    lease_id: lease.lease.id,
    task_id: lease.lease.task_id ?? "tsk_…",
    status: "done",
    summary: "…",
    pr: null,
    branch: typeof branch === "string" ? branch : null,
    questions: [],
    artifacts: [{ kind: "commit", ref: "https://…" }],
  });
  return `${NO_REPORT_MESSAGE}。${reason}。\`\`\`qt-report の囲みの中に、次の形の JSON を1つだけ書いてください: ${example}`;
}

/** 応答の本文そのものが読めないときの文面。Worker を催促しても直らないため、Conductor を起こす */
export const UNREADABLE_RESPONSE_MESSAGE =
  "Worker の最後の応答の本文を読み取れませんでした。list_events の返り値の形と mod の読み取り (executors/session-events.ts) が合っているかを確かめてください。Worker には催促していません";

/** 上限に当たったことを控え、戻る時刻まで確かめを延ばす (needs_input にも見つからないにもしない) */
function deferForRateLimit(resetAt: number): ExecStatus {
  state.ghRateLimitUntil = Math.max(state.ghRateLimitUntil ?? 0, resetAt);
  return waitingStatus(resetAt);
}

function waitingStatus(resetAt: number): ExecStatus {
  const at = new Date(resetAt).toISOString();
  return {
    state: "working",
    note: `GitHub の API の上限に当たったため、報告の確かめを ${at} まで延ばしています`,
  };
}

/** 控えた上限がまだ戻っていなければ、確かめを延ばす状態を返す。戻っていれば控えを消す */
function rateLimitWait(now: number): ExecStatus | null {
  const until = state.ghRateLimitUntil;
  if (until === null) return null;
  if (now >= until) {
    state.ghRateLimitUntil = null;
    return null;
  }
  return waitingStatus(until);
}

// Worker はコミットの URL を種類 url で書くことがあるので、Hub が commit として数えるものはすべて確かめる
function reportCommits(report: { artifacts?: { kind: string; ref: string }[] | null }) {
  return (report.artifacts ?? []).filter((a) => normalizeArtifactKind(a.kind, a.ref) === "commit");
}

/** 報告のブランチを受け入れるか。QT-BRANCH と同じか、`<QT-BRANCH>-` で始まる別名なら受け入れる */
export function isAcceptedReportBranch(expectedBranch: string, reportBranch: string): boolean {
  return reportBranch === expectedBranch || reportBranch.startsWith(`${expectedBranch}-`);
}

/** 最後の応答から qt-report を取り出して検証し、finished か needs_input を返す */
export async function verifyFinished(
  toolCall: ToolCall,
  lease: LeaseWithContext,
  lastResponse: string,
  processRun?: ProcessRun,
  /** repo が無いプロジェクトで、報告のコミットが作業フォルダに実在するか (FIX-36) */
  localCommitExists?: (sha: string) => Promise<boolean>,
): Promise<ExecStatus> {
  const github = createGithubReader(toolCall, processRun);
  if (!lastResponse.trim()) {
    return { state: "needs_input", questions: [UNREADABLE_RESPONSE_MESSAGE] };
  }
  const report = parseQtReport(lastResponse);
  if (!report) {
    return { state: "needs_input", questions: [noReportQuestion(lastResponse, lease)] };
  }
  const problems: string[] = [];
  if (report.lease_id !== lease.lease.id) {
    problems.push(
      `qt-report の lease_id (${report.lease_id}) が lease (${lease.lease.id}) と一致しません`,
    );
  }
  const taskId = lease.lease.task_id;
  if (taskId && report.task_id !== taskId) {
    problems.push(`qt-report の task_id (${report.task_id}) がタスク (${taskId}) と一致しません`);
  }
  // FIX-22: ブランチ検査は形ではなく QT-BRANCH との一致 (lease の external_ref に控えがある)
  const expectedBranch =
    typeof lease.lease.external_ref?.brief_branch === "string"
      ? (lease.lease.external_ref.brief_branch as string)
      : null;
  if (report.branch && expectedBranch && !isAcceptedReportBranch(expectedBranch, report.branch)) {
    problems.push(
      `報告のブランチ (${report.branch}) が指示書の QT-BRANCH (${expectedBranch}) と一致しません`,
    );
  }
  // FIX-26 (EX-05): QT-PR: none の照合は PR ではなくコミットの実在に替える
  const briefPr =
    typeof lease.lease.external_ref?.brief_pr === "string"
      ? (lease.lease.external_ref.brief_pr as string)
      : null;
  if (!lease.project.repo && localCommitExists) {
    // FIX-36: repo が無いので GitHub は見ず、PR は作れない。コミットは作業フォルダで確かめる
    if (report.pr) {
      problems.push(
        `repo の無いプロジェクトで PR (${report.pr}) が報告されています。PR は作れません`,
      );
    }
    for (const a of reportCommits(report)) {
      // Diversion のコミットはクラウドにあり、作業フォルダの git では引けないので形だけを見る
      if (diversionCommitOf(a.ref)) continue;
      const sha = commitShaOf(a.ref);
      if (!sha) {
        problems.push(
          `報告のコミット (${a.ref}) が sha か Diversion のコミットの URL の形ではありません`,
        );
      } else if (!(await localCommitExists(sha))) {
        problems.push(`報告のコミット (${a.ref}) が作業フォルダに見つかりません (EX-05)`);
      }
    }
  } else if (briefPr === "none") {
    if (report.pr) {
      problems.push(
        `QT-PR: none のタスクで PR (${report.pr}) が報告されています。direct のプロジェクトでは PR を作りません (EX-02)`,
      );
    }
    // コミットの在りかは、受け入れた報告のブランチ (別名ならその名前) で確かめる
    const target =
      report.branch && expectedBranch && isAcceptedReportBranch(expectedBranch, report.branch)
        ? report.branch
        : (expectedBranch ?? requireBranchPolicy(lease.project.config, lease.project.id).base);
    const repoFull = parseRepoFull(lease.project.repo);
    const commits = reportCommits(report).map((a) => a.ref);
    // 上限の最中は GitHub を叩かず、戻る時刻まで確かめを延ばす (上限を分け合っているため)
    const waiting =
      commits.length > 0 && ((repoFull && target) || commits.some((ref) => parseCommitUrl(ref)))
        ? rateLimitWait(Date.now())
        : null;
    if (waiting) return waiting;
    // 別のリポジトリの既定のブランチは、リポジトリごとに1回だけ読む
    const defaultBranches = new Map<string, string | null>();
    for (const ref of commits) {
      const urlRepo = parseCommitUrl(ref);
      // URL でない報告はプロジェクトのリポジトリでしか確かめられないので、読めなければ今までどおり飛ばす
      if (!urlRepo && (!repoFull || !target)) continue;
      const sha = commitShaOf(ref);
      if (!sha) {
        problems.push(`報告のコミット (${ref}) が sha の形ではありません`);
        continue;
      }
      const sameRepo =
        !urlRepo ||
        (repoFull !== null &&
          urlRepo.owner.toLowerCase() === repoFull.owner.toLowerCase() &&
          urlRepo.repo.toLowerCase() === repoFull.repo.toLowerCase());
      if (sameRepo) {
        if (!repoFull || !target) continue;
        const exists = await commitExistsOnBase(github, repoFull.owner, repoFull.repo, target, sha);
        if (typeof exists === "object") return deferForRateLimit(exists.rateLimitedUntil);
        if (!exists) {
          problems.push(
            `報告のコミット (${ref}) が ${repoFull.owner}/${repoFull.repo} の ${target} に見つかりません (EX-05)`,
          );
        }
        continue;
      }
      // URL が別のリポジトリを指すときは、そのリポジトリの既定のブランチから辿れるかで確かめる。
      // 既定のブランチ名が読めないときは HEAD (既定のブランチの先端) で辿る
      const key = `${urlRepo.owner}/${urlRepo.repo}`.toLowerCase();
      if (!defaultBranches.has(key)) {
        const branch = await defaultBranchOf(github, urlRepo.owner, urlRepo.repo);
        if (branch !== null && typeof branch === "object") {
          return deferForRateLimit(branch.rateLimitedUntil);
        }
        defaultBranches.set(key, branch);
      }
      const defaultBranch = defaultBranches.get(key) ?? null;
      const exists = await commitExistsOnBase(
        github,
        urlRepo.owner,
        urlRepo.repo,
        defaultBranch ?? "HEAD",
        sha,
      );
      if (typeof exists === "object") return deferForRateLimit(exists.rateLimitedUntil);
      if (!exists) {
        problems.push(
          `報告のコミット (${ref}) が ${urlRepo.owner}/${urlRepo.repo} の ${defaultBranch ?? "既定のブランチ"} に見つかりません (EX-05)`,
        );
      }
    }
  } else if (report.pr) {
    const ref = parsePrRef(report.pr);
    if (!ref) {
      problems.push(`PR の参照 ${report.pr} が owner/repo#N の形ではありません`);
    } else {
      const waiting = rateLimitWait(Date.now());
      if (waiting) return waiting;
      const res = await github.getPullRequest(ref.owner, ref.repo, ref.number);
      const pr = (
        res.found && typeof res.value === "object" && res.value !== null ? res.value : null
      ) as { head?: { ref?: string } } | null;
      if (!res.found && res.reason === "rate_limited") return deferForRateLimit(res.resetAt);
      if (!res.found && res.reason === "error") {
        problems.push(`PR ${report.pr} を GitHub で確認できませんでした (${res.detail})`);
      } else if (!pr) {
        problems.push(`PR ${report.pr} が GitHub に見つかりません`);
      } else if (report.branch && pr.head?.ref && pr.head.ref !== report.branch) {
        problems.push(
          `PR のブランチ (${pr.head.ref}) が報告のブランチ (${report.branch}) と一致しません`,
        );
      }
    }
  }
  if (problems.length > 0) return { state: "needs_input", questions: problems };
  return { state: "finished", report };
}
