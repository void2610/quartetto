import { parseBriefHeaders } from "@quartetto/core/pure/brief";
// Quartetto Worker mod の入口 (F-30, 8節)。W-06: Worker は Hub にアクセスしない。
import type { Register } from "claude-code";
import {
  applyWorkerToolList,
  checkStopReport,
  checkWorkerToolCall,
  pushTargetBranch,
} from "./worker.js";

export const register: Register = (on, _options) => {
  // W-03: 最初のプロンプトの QT-LEASE / QT-TASK 行を読み取り、$.state に保存する
  on("prompt.submit", ($, e, next) => {
    if (!$.state.briefRead) {
      $.state.briefRead = true;
      const headers = parseBriefHeaders(e.text);
      if (headers.lease_id) {
        $.state.leaseId = headers.lease_id;
        $.state.taskId = headers.task_id;
      }
    }
    return next(e);
  });

  // W-01 / W-02: ツール一覧から取り除く (lease のあるセッションだけ)
  on("tool.list", ($, e, next) => {
    if (!$.state.leaseId) return next(e);
    return next({ ...e, tools: applyWorkerToolList(e.tools) });
  });

  // W-02 / W-05: マージと、形の違うブランチへの push を拒否する
  on("tool.call", async ($, e, next) => {
    if (!$.state.leaseId) return next(e);
    let currentBranch: string | null = null;
    if (e.tool === "Bash") {
      const command = String(e.input.command ?? "");
      if (pushTargetBranch(command) === null) {
        try {
          const result = await $.process.run("git", ["branch", "--show-current"]);
          currentBranch = result.stdout.trim() || null;
        } catch {
          currentBranch = null;
        }
      }
    }
    const decision = checkWorkerToolCall(
      { tool: e.tool, input: e.input },
      { leaseId: $.state.leaseId, taskId: $.state.taskId },
      currentBranch,
    );
    if (decision.action === "deny") return { deny: decision.reason };
    return next(e);
  }).catch((_$, e, next) =>
    next.called ? next(e) : { deny: "Worker mod の判定でエラーが発生したため拒否します" },
  );

  // W-04: 停止前に qt-report を確認する。無ければ停止を止めて理由を返す
  on("classic.Stop", ($, e, next) => {
    const text = e.last_response ?? e.response ?? e.text ?? "";
    const verdict = checkStopReport(text, { leaseId: $.state.leaseId });
    if (!verdict.ok) return { deny: verdict.reason };
    return next(e);
  });
};
