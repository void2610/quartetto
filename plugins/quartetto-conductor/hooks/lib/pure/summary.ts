// GET /v1/summary の形 (6.8)。Hub と mod はこの型を共有する (FIX-06)。
export interface SummaryLease {
  id: string;
  executor_id: string;
  project_id: string;
  task_id: string | null;
  acquired_at: string;
  external_ref: Record<string, unknown>;
}

export interface SummaryPool {
  id: string;
  capacity: number | null;
  paused_until: string | null;
  /** その pool を使っている active な lease の数 */
  active: number;
}

export interface SummaryPr {
  ref: string;
  state: string;
  task_id: string | null;
  lease_id: string | null;
  updated_at: string;
}

/** 開いた agenda が指す閉じた lease・済んだタスク。古い可能性の印 */
export interface AgendaStaleRef {
  id: string;
  state: string;
}

export interface SummaryDue {
  id: string;
  kind: string;
  content: string;
  ref?: string | null;
  due_at: string;
  stale_refs?: AgendaStaleRef[];
}

export interface SummaryResponse {
  tasks_by_status: Record<string, number>;
  active_leases: SummaryLease[];
  pools: SummaryPool[];
  prs_needing_attention: SummaryPr[];
  agenda: { open_questions: number; due: SummaryDue[] };
  /** conductor-memory: 未処理の依頼 (open な followup で ref が発言) の件数 */
  unprocessed_instructions?: number;
  /** conductor-memory: active な memory の件数 */
  active_memories?: number;
}
