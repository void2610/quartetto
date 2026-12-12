// Conductor の台のローカルの Conductor (R-37) には GitHub の MCP が無いため、MCP が使えないときはログイン済みの gh で読む (FIX-32 (4))。
import type { ProcessRun, ToolCall } from "../caps.js";
import { unwrapToolResult } from "../tool-result.js";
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

export function createGithubReader(toolCall: ToolCall, processRun?: ProcessRun): GithubReader {
  /** MCP の呼び出しが拒否・例外 (ツールが無い) のときだけ gh へ回す。MCP が答えた結果はそのまま使う */
  async function read(
    mcp: { tool: string } & Record<string, unknown>,
    apiPath: string,
  ): Promise<GithubRead> {
    try {
      const res = await toolCall(mcp);
      if (!(res && typeof res === "object" && "deny" in res && typeof res.deny === "string")) {
        const value = unwrapToolResult(res);
        return value === null || value === undefined
          ? { found: false, reason: "not_found", detail: "MCP が空を返しました" }
          : { found: true, value };
      }
    } catch {
      // MCP のツールが無い (ローカルの Conductor)
    }
    if (!processRun) return invalid("GitHub の MCP も gh も使えません");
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
      return read(
        { tool: "mcp__github__get_pull_request", owner, repo, pull_number: number },
        `repos/${owner}/${repo}/pulls/${number}`,
      );
    },
    async getRepository(owner, repo) {
      if (!NAME_RE.test(owner) || !NAME_RE.test(repo)) {
        return invalid(`リポジトリの参照が不正です: ${owner}/${repo}`);
      }
      // GitHub の MCP にこの口が無い環境では、呼び出しが拒否・例外になり gh へ回る
      return read({ tool: "mcp__github__get_repository", owner, repo }, `repos/${owner}/${repo}`);
    },
    async listCommits(owner, repo, base) {
      if (!NAME_RE.test(owner) || !NAME_RE.test(repo) || !REF_RE.test(base)) {
        return invalid(`ブランチの参照が不正です: ${owner}/${repo}@${base}`);
      }
      return read(
        { tool: "mcp__github__list_commits", owner, repo, sha: base, per_page: 1 },
        `repos/${owner}/${repo}/commits?sha=${encodeURIComponent(base)}&per_page=1`,
      );
    },
    async getCommit(owner, repo, sha) {
      if (!NAME_RE.test(owner) || !NAME_RE.test(repo) || !SHA_RE.test(sha)) {
        return invalid(`コミットの参照が不正です: ${owner}/${repo}@${sha}`);
      }
      return read(
        { tool: "mcp__github__get_commit", owner, repo, sha },
        `repos/${owner}/${repo}/commits/${sha}`,
      );
    },
  };
}
