import type { Caps } from "./caps.js";
import { hubGet } from "./hub-client.js";

interface TaskView {
  project_id?: string;
  artifacts?: { kind?: string }[];
  symptoms?: { id: string; words: string }[];
  leases?: { acquired_at?: string }[];
  recent_events?: {
    type?: string;
    lease_id?: string | null;
    created_at?: string;
    payload?: { state?: string; deliverables?: unknown };
  }[];
}

/** 済みの報告の成果物。写していない古い出来事は null (見る物があったものとして扱う) */
function deliverablesOf(payload: { deliverables?: unknown } | undefined) {
  const d = payload?.deliverables;
  return Array.isArray(d) ? (d as { kind?: unknown; ref?: unknown }[]) : null;
}

/**
 * 最後に Worker が済みを報告した時刻。報告が見当たらなければ最後に作業を渡した時刻。
 * 成果物がコミット・PR だけで、どれも前の報告に出ていた報告 (表だけの報告など) は、見る物が変わらないので数えない
 */
export function lastReportAt(task: TaskView): number {
  const finished = (task.recent_events ?? [])
    .filter((e) => e.type === "worker.status" && e.payload?.state === "finished")
    .map((e) => ({ at: Date.parse(e.created_at ?? ""), deliverables: deliverablesOf(e.payload) }))
    .sort((a, b) => a.at - b.at);
  const seenRefs = new Set<unknown>();
  const reports: number[] = [];
  for (const r of finished) {
    const nothingNew =
      r.deliverables !== null &&
      r.deliverables.length > 0 &&
      r.deliverables.every((d) => (d.kind === "commit" || d.kind === "pr") && seenRefs.has(d.ref));
    if (!nothingNew) reports.push(r.at);
    for (const d of r.deliverables ?? []) seenRefs.add(d.ref);
  }
  const acquired = (task.leases ?? []).map((l) => Date.parse(l.acquired_at ?? ""));
  const candidates = [...reports, ...acquired].filter((t) => Number.isFinite(t));
  return candidates.length > 0 ? Math.max(...candidates) : 0;
}

/**
 * 症状のあるタスクを、最後の報告の後に受け取らないまま済みとして閉じようとしたら理由を返す。
 * leaseId を渡したときは、その Worker が済みを報告した場合だけ見る (済む前に止めて閉じるのは完了にならないため)
 */
export async function acceptanceRefusal(
  fetch: Caps["fetch"],
  hubUrl: string,
  taskId: string,
  leaseId?: string,
): Promise<string | null> {
  const task = (await hubGet(fetch, hubUrl, `/v1/tasks/${taskId}`)) as TaskView;
  const open = task.symptoms ?? [];
  if (open.length === 0) return null;
  const events = task.recent_events ?? [];
  if (
    leaseId !== undefined &&
    !events.some(
      (e) =>
        e.type === "worker.status" && e.lease_id === leaseId && e.payload?.state === "finished",
    )
  ) {
    return null;
  }
  const since = lastReportAt(task);
  const judgedAfter = (type: string) =>
    events.some((e) => e.type === type && Date.parse(e.created_at ?? "") >= since);
  if (judgedAfter("task.accepted")) return null;
  if (judgedAfter("task.acceptance_failed")) {
    return "最後の報告は差し戻し済みで、症状が残っています。追加指示で残る点を伝えるか、担当を変更する前に停止を確認してください";
  }
  return `このタスクには人間の言った症状が ${open.length} 件あり、最後の報告の後に受け取っていません。それぞれの場面を確認して検収してから閉じてください: ${open
    .map((s) => `${s.id}「${s.words}」`)
    .join(" / ")}`;
}
