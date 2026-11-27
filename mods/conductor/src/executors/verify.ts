// EX-05: 契約は実行先の外でも検証する。qt-report を core のスキーマで検証し、
// PR とブランチが GitHub に存在すること、ブランチ名が EX-02 の形であることを確かめる。
import {
  type ExecStatus,
  type LeaseWithContext,
  isQtBranchFor,
} from "@quartetto/core/pure/executor";
import { parseQtReport } from "@quartetto/core/pure/report";
import type { ToolCall } from "../caps.js";
import { unwrapToolResult } from "../tool-result.js";

interface PrRef {
  owner: string;
  repo: string;
  number: number;
}

export function parsePrRef(pr: string): PrRef | null {
  const match = pr.match(/^([^/]+)\/([^#]+)#(\d+)$/);
  if (!match) return null;
  return { owner: match[1] as string, repo: match[2] as string, number: Number(match[3]) };
}

/** 報告が無いことを示す文面。起床ループはこの文面を見て報告のやり直しを求める (FIX-11) */
export const NO_REPORT_MESSAGE =
  "最後の応答に有効な qt-report がありません。形式を確かめて報告し直してください";

/** 最後の応答から qt-report を取り出して検証し、finished か needs_input を返す */
export async function verifyFinished(
  toolCall: ToolCall,
  lease: LeaseWithContext,
  lastResponse: string,
): Promise<ExecStatus> {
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
  if (report.branch && taskId && !isQtBranchFor(report.branch, taskId)) {
    problems.push(`ブランチ ${report.branch} が qt/<task-id>-<slug> の形ではありません`);
  }
  if (report.pr) {
    const ref = parsePrRef(report.pr);
    if (!ref) {
      problems.push(`PR の参照 ${report.pr} が owner/repo#N の形ではありません`);
    } else {
      try {
        const res = await toolCall({
          tool: "mcp__github__get_pull_request",
          owner: ref.owner,
          repo: ref.repo,
          pull_number: ref.number,
        });
        const unwrapped = unwrapToolResult(res);
        const pr = (typeof unwrapped === "object" && unwrapped !== null ? unwrapped : null) as {
          head?: { ref?: string };
        } | null;
        if (!pr) problems.push(`PR ${report.pr} が GitHub に見つかりません`);
        else if (report.branch && pr.head?.ref && pr.head.ref !== report.branch) {
          problems.push(
            `PR のブランチ (${pr.head.ref}) が報告のブランチ (${report.branch}) と一致しません`,
          );
        }
      } catch {
        problems.push(`PR ${report.pr} を GitHub で確認できませんでした`);
      }
    }
  }
  if (problems.length > 0) return { state: "needs_input", questions: problems };
  return { state: "finished", report };
}
