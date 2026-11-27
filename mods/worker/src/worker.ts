// Worker mod の判定 (8節)。lease を受けたセッションでだけ働く (W-03)。
import { isQtBranchFor } from "@quartetto/core/pure/executor";
import { extractQtReportRaw, parseQtReport } from "@quartetto/core/pure/report";

/** W-01 / W-02: 一覧から取り除くツール */
export const WORKER_REMOVED_TOOLS = [
  "mcp__claude-code-remote__subscribe_pr_activity",
  "mcp__github__merge_pull_request",
  "mcp__github__enable_pr_auto_merge",
];

export function applyWorkerToolList(tools: string[]): string[] {
  return tools.filter((tool) => !WORKER_REMOVED_TOOLS.includes(tool));
}

export interface WorkerToolCall {
  tool: string;
  input: Record<string, unknown>;
}

export type WorkerDecision = { action: "allow" } | { action: "deny"; reason: string };

const ALLOW: WorkerDecision = { action: "allow" };

function commandWords(command: string): string[] {
  return command.trim().split(/\s+/).filter(Boolean);
}

/** git push の対象ブランチを取り出す。明示が無ければ null (現在のブランチで判定する) */
export function pushTargetBranch(command: string): string | null | undefined {
  const words = commandWords(command);
  const gitIndex = words.indexOf("git");
  if (gitIndex === -1 || words[gitIndex + 1] !== "push") return undefined;
  const rest = words.slice(gitIndex + 2).filter((w) => !w.startsWith("-"));
  if (rest.length < 2) return null;
  const refspec = rest[1] as string;
  return refspec.includes(":") ? (refspec.split(":")[1] as string) : refspec;
}

export function checkWorkerToolCall(
  call: WorkerToolCall,
  state: { leaseId: string | null; taskId: string | null },
  currentBranch?: string | null,
): WorkerDecision {
  // W-03: QT-LEASE の無いセッションではすべて無効
  if (!state.leaseId) return ALLOW;
  if (call.tool !== "Bash") return ALLOW;
  const command = String(call.input.command ?? "");
  const words = commandWords(command);
  // W-02: gh pr merge は拒否
  if (words[0] === "gh" && words[1] === "pr" && words[2] === "merge") {
    return { action: "deny", reason: "PR のマージは Conductor と人間が行います (W-02)" };
  }
  // W-05: 作業ブランチは qt/<task-id>-<slug> に限る
  const target = pushTargetBranch(command);
  if (target !== undefined) {
    const branch = target ?? currentBranch ?? null;
    if (branch && state.taskId && !isQtBranchFor(branch, state.taskId)) {
      return {
        action: "deny",
        reason: `push 先は qt/${state.taskId}-<slug> の形だけです (W-05)。対象: ${branch}`,
      };
    }
  }
  return ALLOW;
}

/** W-04: 最後の応答に qt-report があり、スキーマに合うか */
export function checkStopReport(
  text: string,
  state: { leaseId: string | null },
): { ok: true } | { ok: false; reason: string } {
  if (!state.leaseId) return { ok: true };
  const raw = extractQtReportRaw(text);
  if (raw === null) {
    return {
      ok: false,
      reason:
        "最後の応答に qt-report ブロックがありません。作業を終える前に、指示書の「報告」の形式で qt-report を書いてください (W-04)",
    };
  }
  const report = parseQtReport(text);
  if (!report) {
    return {
      ok: false,
      reason:
        "qt-report の形式が @quartetto/core のスキーマに合いません。lease_id / task_id / status / summary を確かめて書き直してください (W-04)",
    };
  }
  if (report.lease_id !== state.leaseId) {
    return {
      ok: false,
      reason: `qt-report の lease_id がこのセッションの lease (${state.leaseId}) と一致しません (W-04)`,
    };
  }
  return { ok: true };
}
