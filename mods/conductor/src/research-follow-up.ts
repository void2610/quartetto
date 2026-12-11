import type { LeaseWithContext } from "@quartetto/core/pure/executor";
import type { Caps } from "./caps.js";
import { hubGet } from "./hub-client.js";

// GET /v1/tasks/:id はタスクの欄と artifacts を同じ階層で返す
interface ResearchTaskView {
  notes?: string | null;
  data?: { research_follow_up?: { impl_task_id?: unknown; no_adopt_reason?: unknown } } | null;
  artifacts?: { kind?: string; ref?: string }[];
}

/** 調べ物 (work_kind research) で始めた lease か */
export function isResearchLease(lease: LeaseWithContext): boolean {
  return (lease.lease.external_ref as { work_kind?: unknown } | null)?.work_kind === "research";
}

/**
 * 調べ物のレポートを閉じて終わりにさせない。取り入れる実装のタスクの notes にレポートのリンクがあるか、
 * 取り入れない理由が data.research_follow_up に書かれるまで、閉じるのを断る
 */
export async function researchFollowUpRefusal(
  fetch: Caps["fetch"],
  hubUrl: string,
  taskId: string,
): Promise<string | null> {
  const view = (await hubGet(fetch, hubUrl, `/v1/tasks/${taskId}`)) as ResearchTaskView;
  const docs = (view.artifacts ?? [])
    .filter((a) => a.kind === "doc" && /^https?:\/\//.test(a.ref ?? ""))
    .map((a) => a.ref as string);
  if (docs.length === 0) return null;
  const follow = view.data?.research_follow_up ?? {};
  if (typeof follow.no_adopt_reason === "string" && follow.no_adopt_reason.trim()) return null;
  const implId = typeof follow.impl_task_id === "string" ? follow.impl_task_id.trim() : "";
  if (implId) {
    const impl = (await hubGet(fetch, hubUrl, `/v1/tasks/${implId}`).catch(
      () => null,
    )) as ResearchTaskView | null;
    if (!impl) {
      return `data.research_follow_up.impl_task_id の ${implId} が Hub に見つかりません。取り入れる実装のタスクの id を書き直してから閉じてください`;
    }
    const notes = impl.notes ?? "";
    if (docs.some((d) => notes.includes(d))) return null;
    return `実装のタスク ${implId} の notes に調べ物のレポートのリンク（${docs[0]}）がありません。qt_task_update でその notes にリンクを書いてから閉じてください`;
  }
  return `調べ物のレポート（${docs.join(" ")}）を閉じて終わりにしません。取り入れる候補があれば、実装のタスクを作るか今の実装のタスクに渡し、その notes にレポートのリンクを書いて、このタスクの data.research_follow_up に {"impl_task_id": "<実装のタスクの id>"} を qt_task_update で書いてください。取り入れないなら {"no_adopt_reason": "<理由>"} を書いてください。そのあとで閉じます`;
}
