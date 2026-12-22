// 報告の確かめに使う GitHub の読み取り。ログイン済みの gh で読む
import type { ProcessRun } from "../caps.js";
import { isRateLimitDetail, readRateLimitResetAt } from "./gh-rate-limit.js";

export type GithubRead =
  | { found: true; value: unknown }
  | { found: false; reason: "not_found" | "error"; detail: string }
  /** API の上限。見つからない・認証切れではない。resetAt (ms) まで確かめを延ばす */
  | { found: false; reason: "rate_limited"; detail: string; resetAt: number };

export interface GithubReader {
  getPullRequest(owner: string, repo: string, number: number): Promise<GithubRead>;
  /** リポジトリそのもの (既定のブランチ名 default_branch を読むため) */
  getRepository(owner: string, repo: string): Promise<GithubRead>;
  /** base の先端のコミット1件 (list_commits の per_page: 1 と同じ形の配列) */
  listCommits(owner: string, repo: string, base: string): Promise<GithubRead>;
  getCommit(owner: string, repo: string, sha: string): Promise<GithubRead>;
}

const NAME_RE = /^[A-Za-z0-9._-]+$/;
const SHA_RE = /^[0-9a-f]{7,40}$/;
// ブランチ名は Worker の報告や設定から来るため、API のパスを外れる文字を通さない
const REF_RE = /^[A-Za-z0-9._/-]+$/;

function invalid(detail: string): GithubRead {
  return { found: false, reason: "error", detail };
}

export function createGithubReader(processRun: ProcessRun): GithubReader {
  async function read(apiPath: string): Promise<GithubRead> {
    let out: Awaited<ReturnType<ProcessRun>>;
    try {
      out = await processRun(["gh", "api", apiPath]);
    } catch (err) {
      return invalid(`gh を実行できません: ${String(err)}`);
    }
    if (out.exitCode !== 0) {
      const detail = (out.stderr || out.stdout).trim();
      if (isRateLimitDetail(detail)) {
        return {
          found: false,
          reason: "rate_limited",
          detail,
          resetAt: await readRateLimitResetAt(processRun),
        };
      }
      return {
        found: false,
        reason: /HTTP 404/.test(detail) ? "not_found" : "error",
        detail,
      };
    }
    try {
      return { found: true, value: JSON.parse(out.stdout) as unknown };
    } catch {
      return invalid("gh api の出力を JSON として読めません");
    }
  }

  return {
    async getPullRequest(owner, repo, number) {
      if (!NAME_RE.test(owner) || !NAME_RE.test(repo) || !Number.isInteger(number)) {
        return invalid(`PR の参照が不正です: ${owner}/${repo}#${number}`);
      }
      return read(`repos/${owner}/${repo}/pulls/${number}`);
    },
    async getRepository(owner, repo) {
      if (!NAME_RE.test(owner) || !NAME_RE.test(repo)) {
        return invalid(`リポジトリの参照が不正です: ${owner}/${repo}`);
      }
      return read(`repos/${owner}/${repo}`);
    },
    async listCommits(owner, repo, base) {
      if (!NAME_RE.test(owner) || !NAME_RE.test(repo) || !REF_RE.test(base)) {
        return invalid(`ブランチの参照が不正です: ${owner}/${repo}@${base}`);
      }
      return read(`repos/${owner}/${repo}/commits?sha=${encodeURIComponent(base)}&per_page=1`);
    },
    async getCommit(owner, repo, sha) {
      if (!NAME_RE.test(owner) || !NAME_RE.test(repo) || !SHA_RE.test(sha)) {
        return invalid(`コミットの参照が不正です: ${owner}/${repo}@${sha}`);
      }
      return read(`repos/${owner}/${repo}/commits/${sha}`);
    },
  };
}
