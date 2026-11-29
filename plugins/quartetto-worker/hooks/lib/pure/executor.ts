// ExecutorAdapter インターフェースと共通状態 (9.0)。外部依存なし (MR-02)。
import type { QtReport } from "./report.js";

/** EX-04: status が返す共通状態 */
export type ExecStatus =
  | { state: "working"; note?: string; last_activity_at?: string }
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

/** ブランチの運用 (R-35, PJ-04)。projects.config.branch_policy に入る */
export interface BranchPolicy {
  mode: "pr" | "direct";
  /** 既定のブランチ */
  base: string;
}

/** project.config から branch_policy を取り出す。形が合わなければ null (PJ-04) */
export function branchPolicyOf(config: unknown): BranchPolicy | null {
  if (typeof config !== "object" || config === null) return null;
  const bp = (config as Record<string, unknown>).branch_policy;
  if (typeof bp !== "object" || bp === null) return null;
  const { mode, base } = bp as Record<string, unknown>;
  if (mode !== "pr" && mode !== "direct") return null;
  if (typeof base !== "string" || !base) return null;
  return { mode, base };
}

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
  /** 許可のカードで断る操作ができるアダプターだけが持つ */
  deny?(lease: LeaseWithContext): Promise<void>;
  cancel(lease: LeaseWithContext): Promise<void>;
  close(lease: LeaseWithContext): Promise<void>;
}

/** 作業ブランチ名の既定 (QT-BRANCH が無い古い指示書向けの fallback)。
 *  FIX-22 / R-33: 命名規則は廃止され、ブランチは Conductor が QT-BRANCH で決める */
export function qtBranchName(taskId: string, slug: string): string {
  return `qt/${taskId}-${slug}`;
}
