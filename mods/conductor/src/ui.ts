// 画面 (7.8)。ペインのモデルと帯・ステータスラインの文を作る純粋関数と、summary の反映。
// 描画そのもの (ui.render) は register.ts が行う。
import type { SummaryResponse } from "@quartetto/core/pure/summary";
import {
  type Authorization,
  isAuthorizationActive,
  pruneAuthorizations,
} from "./authorizations.js";
import type { HubFetch, UiStatus } from "./caps.js";
import { hubGet } from "./hub-client.js";
import { state } from "./state.js";

/** summary の形は Hub と @quartetto/core で共有する (6.8, FIX-06)。欠けた応答にも耐えるよう Partial で受ける */
export type SummaryShape = Partial<SummaryResponse>;

export interface PaneModel {
  title: "Quartetto";
  questions: string[];
  prs: { ref: string; state: string }[];
  leases: { id: string; executor_id: string; project_id: string }[];
  open_tasks: Record<string, number>;
  active_authorizations: number;
}

/** UI-01: 上から、未回答の質問、対応が必要な PR、有効な lease、未完了のタスク、許可 */
export function buildPaneModel(
  summary: SummaryShape,
  authorizations: Authorization[],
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
    active_authorizations: authorizations.filter((a) => isAuthorizationActive(a, now)).length,
  };
}

/** UI-02 (FIX-23): AbovePrompt の帯に、有効な許可 (scope と引用の先頭) を出す */
export function abovePromptText(authorizations: Authorization[], now: Date): string {
  const active = pruneAuthorizations(authorizations, now);
  if (active.length === 0) return "quartetto: 許可なし";
  const parts = active.map((a) => `${a.scope}「${a.quote.slice(0, 16)}」`);
  return `quartetto: ${parts.join(" · ")}`;
}

/** UI-03: ステータスライン */
export function statusLineText(summary: SummaryShape): string {
  const running = summary.active_leases?.length ?? 0;
  const attention =
    (summary.prs_needing_attention?.length ?? 0) + (summary.agenda?.open_questions ?? 0);
  return `qt: 稼働 ${running} · 要対応 ${attention}`;
}

/** summary を取得してキャッシュし、ステータスラインへ反映する */
export async function refreshSummaryUi(
  fetch: HubFetch,
  hubUrl: string,
  uiStatus: UiStatus,
): Promise<void> {
  try {
    const summary = (await hubGet(fetch, hubUrl, "/v1/summary")) as SummaryShape;
    state.summaryCache = summary as Record<string, unknown>;
    uiStatus(statusLineText(summary));
  } catch {
    // 届かないときは表示を変えない (CX-04 の文脈とは別扱い)
  }
}

/** UI-01: ペイン「Quartetto」の中身を行の並びで返す (描画は register.ts) */
export function paneLines(now: Date): string[] {
  const summary = (state.summaryCache ?? {}) as SummaryShape;
  const model = buildPaneModel(summary, state.authorizations, now);
  const lines: string[] = [];
  for (const q of model.questions) lines.push(`質問: ${q}`);
  for (const pr of model.prs) lines.push(`PR ${pr.ref}: ${pr.state}`);
  for (const lease of model.leases) {
    lines.push(`lease ${lease.id}: ${lease.executor_id} / ${lease.project_id}`);
  }
  const tasks = Object.entries(model.open_tasks)
    .map(([status, n]) => `${status} ${n}`)
    .join(" · ");
  if (tasks) lines.push(`タスク: ${tasks}`);
  const scopes = pruneAuthorizations(state.authorizations, now).map((a) => a.scope);
  lines.push(`許可: ${scopes.length ? scopes.join(", ") : "なし"}`);
  return lines;
}
