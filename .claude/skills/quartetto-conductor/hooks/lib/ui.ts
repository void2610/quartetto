// 画面 (7.8)。ペインのモデルと帯・ステータスラインの文を作る純粋関数と、登録を担当する。
import type { Dollar } from "claude-code";
import { hubGet } from "./hub-client.js";
import { type Grant, type Mode, isGrantActive } from "./modes.js";

export interface SummaryShape {
  tasks_by_status?: Record<string, number>;
  active_leases?: { id: string; executor_id: string; project_id: string; task_id: string | null }[];
  prs_needing_attention?: { ref: string; state: string }[];
  agenda?: { open_questions: number; due?: { content: string }[] };
}

export interface PaneModel {
  title: "Quartetto";
  questions: string[];
  prs: { ref: string; state: string }[];
  leases: { id: string; executor_id: string; project_id: string }[];
  open_tasks: Record<string, number>;
  mode: Mode;
  active_grants: number;
}

/** UI-01: 上から、未回答の質問、対応が必要な PR、有効な lease、未完了のタスク、モードと許可 */
export function buildPaneModel(
  summary: SummaryShape,
  mode: Mode,
  grants: Grant[],
  now: Date,
): PaneModel {
  const tasksByStatus = summary.tasks_by_status ?? {};
  const openTasks: Record<string, number> = {};
  for (const [status, n] of Object.entries(tasksByStatus)) {
    if (status !== "done" && status !== "cancelled") openTasks[status] = n;
  }
  return {
    title: "Quartetto",
    questions: (summary.agenda?.due ?? []).map((d) => d.content),
    prs: (summary.prs_needing_attention ?? []).map((p) => ({ ref: p.ref, state: p.state })),
    leases: (summary.active_leases ?? []).map((l) => ({
      id: l.id,
      executor_id: l.executor_id,
      project_id: l.project_id,
    })),
    open_tasks: openTasks,
    mode,
    active_grants: grants.filter((g) => isGrantActive(g, now)).length,
  };
}

/** UI-02: AbovePrompt の帯 (モードと有効な許可の数) */
export function abovePromptText(mode: Mode, grants: Grant[], now: Date): string {
  const active = grants.filter((g) => isGrantActive(g, now)).length;
  return `quartetto: ${mode} · 許可 ${active}`;
}

/** UI-03: ステータスライン */
export function statusLineText(summary: SummaryShape): string {
  const running = summary.active_leases?.length ?? 0;
  const attention =
    (summary.prs_needing_attention?.length ?? 0) + (summary.agenda?.open_questions ?? 0);
  return `qt: 稼働 ${running} · 要対応 ${attention}`;
}

/** summary を取得してキャッシュし、帯とステータスラインへ反映する */
export async function refreshSummaryUi($: Dollar, hubUrl: string): Promise<void> {
  try {
    const summary = (await hubGet($, hubUrl, "/v1/summary")) as SummaryShape;
    $.state.summaryCache = summary as Record<string, unknown>;
    $.ui.status(statusLineText(summary));
  } catch {
    // 届かないときは表示を変えない (CX-04 の文脈とは別扱い)
  }
}

/** UI-01: ペイン「Quartetto」を開く */
export function openPane($: Dollar): void {
  const summary = ($.state.summaryCache ?? {}) as SummaryShape;
  const model = buildPaneModel(summary, $.state.mode ?? "think", $.state.grants ?? [], new Date());
  $.ui.open({ title: "Quartetto", model });
}
