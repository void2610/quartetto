import { parseBriefHeaders } from "@quartetto/core/pure/brief";
import { isHumanUtterance } from "@quartetto/core/pure/origin";
// Quartetto Worker mod の入口 (F-30, 8節)。W-06: Worker は Hub にアクセスしない。
// 状態はモジュールの値として持つ (実物の $ に state という名詞はない)。
import type { Register } from "claude-code";
import {
  type HumanUtteranceLike,
  applyWorkerToolList,
  checkStopReport,
  checkWorkerToolCall,
  pushTargetBranches,
} from "./worker.js";

interface WorkerState {
  briefRead: boolean;
  leaseId: string | null;
  taskId: string | null;
  branch: string | null;
  /** QT-PR (FIX-26, W-03) */
  pr: "open" | "none" | null;
  /** git pull --rebase を実行したか (W-05) */
  pulledRebase: boolean;
  /** このセッションで人間がじかに書いた発言 (W-05 の main への push の言いつけを読む) */
  humanUtterances: HumanUtteranceLike[];
}

const state: WorkerState = {
  briefRead: false,
  leaseId: null,
  taskId: null,
  branch: null,
  pr: null,
  pulledRebase: false,
  humanUtterances: [],
};

export const register: Register = (on, _options) => {
  // W-03: 最初のプロンプトの QT-LEASE / QT-TASK / QT-BRANCH / QT-PR 行を読み取り、状態に保存する。
  // lease を受けたセッションへ人間以外から届いた次の指示書 (qt_exec_assign の使い回し) でも読み直す
  on("prompt.submit", (_$, e, next) => {
    const human = Boolean(e.text) && isHumanUtterance(e.origin.kind, e.text);
    if (!state.briefRead || (state.leaseId && !human)) {
      state.briefRead = true;
      const headers = parseBriefHeaders(e.text ?? "");
      if (headers.lease_id && headers.lease_id !== state.leaseId) {
        state.leaseId = headers.lease_id;
        state.taskId = headers.task_id;
        state.branch = headers.branch;
        state.pr = headers.pr;
        state.pulledRebase = false;
      }
    } else if (human) {
      // W-05: 人間がこのセッションにじかに書いた発言だけを控える (Conductor の send_message や [qt-wake] は数えない)
      state.humanUtterances.push({ text: e.text, at: Date.now() });
      if (state.humanUtterances.length > 50) state.humanUtterances.shift();
    }
    return next(e);
  });

  // W-01 / W-02: ツール一覧から取り除く (lease のあるセッションだけ)
  on("tool.list", async (_$, e, next) => {
    const res = await next(e);
    if (!state.leaseId || !res || !("value" in res) || !res.value) return res;
    const kept = new Set(applyWorkerToolList(res.value.map((t) => t.name)));
    return { value: res.value.filter((t) => kept.has(t.name)) };
  });

  // W-02 / W-05: マージと、形の違うブランチへの push を拒否する
  on("tool.call", async ($, e, next) => {
    if (!state.leaseId) return next(e);
    let currentBranch: string | null = null;
    if (e.tool === "Bash") {
      const command = String((e as { command?: unknown }).command ?? "");
      if (pushTargetBranches(command)?.includes(null)) {
        try {
          const result = await $.process.run(["git", "branch", "--show-current"]);
          currentBranch = result.stdout.trim() || null;
        } catch {
          currentBranch = null;
        }
      }
    }
    const input = e as unknown as Record<string, unknown>;
    const decision = checkWorkerToolCall(
      {
        tool: e.tool,
        input: e.tool === "Bash" ? { command: (e as { command?: unknown }).command } : input,
      },
      state,
      currentBranch,
    );
    if (decision.action === "deny") return { deny: decision.reason };
    return next(e);
  }).catch((_$, e, next) =>
    next.called ? next(e) : { deny: "Worker mod の判定でエラーが発生したため拒否します" },
  );

  // W-04: 停止前に qt-report を確認する。無ければ停止をブロックして理由を返す
  on("classic.Stop", (_$, e, next) => {
    const text = e.last_assistant_message ?? "";
    const verdict = checkStopReport(text, { leaseId: state.leaseId });
    if (!verdict.ok) return { block: verdict.reason };
    return next(e);
  });
};
