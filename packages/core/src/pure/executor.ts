// ExecutorAdapter インターフェースと共通状態 (9.0)。外部依存なし (MR-02)。
import type { QtReport } from "./report.js";

/** EX-04: status が返す共通状態 */
export type ExecStatus =
  | { state: "working"; note?: string }
  | { state: "needs_input"; questions: string[] }
  | { state: "usage_limited"; resets_at?: string }
  | { state: "finished"; report: QtReport }
  | { state: "failed"; reason: string };

export type ExecState = ExecStatus["state"];

export const EXEC_STATES: readonly ExecState[] = [
  "working",
  "needs_input",
  "usage_limited",
  "finished",
  "failed",
];

/** lease + executor + project + task (あれば) をまとめた、アダプターへ渡す文脈 */
export interface LeaseWithContext {
  lease: {
    id: string;
    executor_id: string;
    task_id: string | null;
    external_ref: Record<string, unknown> | null;
    [key: string]: unknown;
  };
  executor: {
    id: string;
    kind: string;
    capabilities: string[];
    config: Record<string, unknown>;
    [key: string]: unknown;
  };
  project: {
    id: string;
    repo: string | null;
    config: Record<string, unknown>;
    [key: string]: unknown;
  };
  task?: {
    id: string;
    title: string;
    brief?: string | null;
    requires?: string[];
    [key: string]: unknown;
  };
}

/** EX-03: すべての実行先が実装する操作 */
export interface ExecutorAdapter {
  kind: string;
  start(lease: LeaseWithContext, brief: string): Promise<{ external_ref: Record<string, unknown> }>;
  status(lease: LeaseWithContext): Promise<ExecStatus>;
  send(lease: LeaseWithContext, text: string): Promise<void>;
  /** 承認カードのボタンを押すなど、画面側の承認操作ができるアダプターだけが持つ */
  approve?(lease: LeaseWithContext): Promise<void>;
  cancel(lease: LeaseWithContext): Promise<void>;
  close(lease: LeaseWithContext): Promise<void>;
}

const BRANCH_RE = /^qt\/(tsk_[0-9a-f]{16})-[a-z0-9][a-z0-9-]*$/;

/** EX-02: 作業ブランチ名 qt/<task-id>-<slug> を作る */
export function qtBranchName(taskId: string, slug: string): string {
  return `qt/${taskId}-${slug}`;
}

/** EX-02 / EX-05: ブランチ名が形を満たし、task_id が一致するか */
export function isQtBranchFor(branch: string, taskId: string): boolean {
  const match = branch.match(BRANCH_RE);
  return match?.[1] === taskId;
}
