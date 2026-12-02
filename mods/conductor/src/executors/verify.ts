// EX-05: 契約は実行先の外でも検証する。qt-report を core のスキーマで検証し、
// PR が GitHub に存在すること、報告のブランチが指示書の QT-BRANCH と一致し、
// PR の head がそのブランチであることを確かめる (FIX-22)。
// FIX-26: QT-PR: none では PR の照合をやめ、報告のコミットが base に実在することを確かめる。
// FIX-36: repo が無いプロジェクトでは GitHub を見ず、コミットが作業フォルダに実在することを確かめる。
// FIX-32 (4): GitHub の MCP が無いローカルの Conductor では gh で確かめる (github.ts)。
import {
  type ExecStatus,
  type LeaseWithContext,
  branchPolicyOf,
} from "@quartetto/core/pure/executor";
import { parseQtReport } from "@quartetto/core/pure/report";
import type { ProcessRun, ToolCall } from "../caps.js";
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

/** base の先端から第一親をたどり、sha が base に実在するか確かめる (EX-05, FIX-26) */
export async function commitExistsOnBase(
  github: GithubReader,
  owner: string,
  repo: string,
  base: string,
  sha: string,
): Promise<boolean> {
  try {
    const tip = await github.listCommits(owner, repo, base);
    let current: string | undefined =
      tip.found && Array.isArray(tip.value)
        ? (tip.value[0] as { sha?: string } | undefined)?.sha
        : undefined;
    for (let step = 0; step < 50 && current; step++) {
      if (current === sha) return true;
      const res = await github.getCommit(owner, repo, current);
      const commit = (res.found ? res.value : null) as { parents?: { sha?: string }[] } | null;
      current = commit?.parents?.[0]?.sha;
    }
    return current === sha;
  } catch {
    return false;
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

/** 応答の本文そのものが読めないときの文面。Worker を催促しても直らないため、Conductor を起こす */
export const UNREADABLE_RESPONSE_MESSAGE =
  "Worker の最後の応答の本文を読み取れませんでした。list_events の返り値の形と mod の読み取り (executors/session-events.ts) が合っているかを確かめてください。Worker には催促していません";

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
    return {
      state: "needs_input",
      questions: [NO_REPORT_MESSAGE],
    };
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
  if (report.branch && expectedBranch && report.branch !== expectedBranch) {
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
    for (const a of (report.artifacts ?? []).filter((x) => x.kind === "commit")) {
      if (!/^[0-9a-f]{4,64}$/i.test(a.ref)) {
        problems.push(`報告のコミット (${a.ref}) が sha の形ではありません`);
      } else if (!(await localCommitExists(a.ref))) {
        problems.push(`報告のコミット (${a.ref}) が作業フォルダに見つかりません (EX-05)`);
      }
    }
  } else if (briefPr === "none") {
    if (report.pr) {
      problems.push(
        `QT-PR: none のタスクで PR (${report.pr}) が報告されています。direct のプロジェクトでは PR を作りません (EX-02)`,
      );
    }
    const base = branchPolicyOf(lease.project.config)?.base ?? expectedBranch;
    const repoFull = parseRepoFull(lease.project.repo);
    const commits = (report.artifacts ?? []).filter((a) => a.kind === "commit").map((a) => a.ref);
    if (repoFull && base) {
      for (const sha of commits) {
        const exists = await commitExistsOnBase(github, repoFull.owner, repoFull.repo, base, sha);
        if (!exists) {
          problems.push(`報告のコミット (${sha}) が ${base} に見つかりません (EX-05)`);
        }
      }
    }
  } else if (report.pr) {
    const ref = parsePrRef(report.pr);
    if (!ref) {
      problems.push(`PR の参照 ${report.pr} が owner/repo#N の形ではありません`);
    } else {
      const res = await github.getPullRequest(ref.owner, ref.repo, ref.number);
      const pr = (
        res.found && typeof res.value === "object" && res.value !== null ? res.value : null
      ) as { head?: { ref?: string } } | null;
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
