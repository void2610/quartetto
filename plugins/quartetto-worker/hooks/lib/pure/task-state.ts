// タスクの状態は 出来事を古い順にたどって Hub が決める (docs/design/task-state.md)
import { WORKER_TEXT_ARTIFACT_EVENT } from "./report.js";

const TASK_STATES = ["open", "in_progress", "review", "done", "interrupted", "cancelled"] as const;
export type TaskState = (typeof TASK_STATES)[number];

/** 状態を動かす出来事の種類。Hub の events.type と同じ名前 */
export const TASK_STATE_EVENT_TYPES = [
  "lease.acquired",
  "lease.released",
  "worker.status",
  "artifact",
  WORKER_TEXT_ARTIFACT_EVENT,
  "task.cancelled",
  "task.reopened",
  "task.state_seed",
] as const;

export interface TaskStateEvent {
  type: string;
  lease_id: string | null;
  payload: Record<string, unknown>;
}

// Worker の報告が済みで閉じたものと、同じ Worker に次を渡したもの。それ以外 (済む前に止めて閉じた stopped・起動の失敗・取り消しなど) は済んでいない
const FINISHED_RELEASE = new Set(["closed", "reassigned"]);

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

export interface FoldTaskStateResult {
  state: TaskState;
  /** 完了の関門で中断にしたときは "no_deliverable" */
  reason: string | null;
}

/** 出来事を古い順にたどって、いまの状態を返す。出来事が無ければ未着手 */
export function foldTaskState(events: readonly TaskStateEvent[]): FoldTaskStateResult {
  let state: TaskState = "open";
  const active = new Set<string>();
  // 報告して終えたが、使い回しのため lease は開いたままの Worker
  const finishedOpen = new Set<string>();
  const prs = new Map<string, string>();
  // 成果物の URL (http(s) の ref を持つ artifact) がタスクに付いたか
  let hasDeliverable = false;
  // lease ごとの最後の作業開始 (取得か working) と、最後に付いた http(s) 成果物の出来事の位置
  const workStartedAt = new Map<string, number>();
  let deliverableAt = -1;
  let gated = false;
  // 完了へ移る直前で関門をかける。PR のマージは PR そのものが成果物なので通す
  const gateDone = (after: TaskState): TaskState => {
    if (after !== "done" || hasDeliverable || anyMerged()) {
      gated = false;
      return after;
    }
    gated = true;
    return "interrupted";
  };
  const prValues = () => [...prs.values()];
  const hasOpenPr = () => prValues().some((s) => s !== "merged" && s !== "closed");
  const anyMerged = () => prValues().some((s) => s === "merged");
  // Worker がいないときの、PR から決まる状態。PR が無ければ null
  const fromPrs = (): TaskState | null => {
    if (prs.size === 0) return null;
    if (hasOpenPr()) return "review";
    return anyMerged() ? "done" : "interrupted";
  };

  for (const [index, ev] of events.entries()) {
    switch (ev.type) {
      case "lease.acquired": {
        if (ev.lease_id) {
          active.add(ev.lease_id);
          workStartedAt.set(ev.lease_id, index);
        }
        state = "in_progress";
        break;
      }
      case "worker.status": {
        const lease = ev.lease_id;
        if (!lease || state === "cancelled") break;
        if (str(ev.payload.state) === "finished") {
          // 報告が済み以外 (needs_input・blocked) なら、Worker は手を止めただけでタスクは進行中のまま
          const reported = str(ev.payload.report_status);
          if (reported && reported !== "done") break;
          if (!active.has(lease)) break;
          active.delete(lease);
          finishedOpen.add(lease);
          if (active.size > 0) break;
          state = gateDone(hasOpenPr() ? "review" : "done");
        } else if (str(ev.payload.state) === "working") {
          workStartedAt.set(lease, index);
          if (!finishedOpen.has(lease)) break;
          // 終えた Worker にまた作業を渡すと、ふたたび作業中に戻る
          finishedOpen.delete(lease);
          active.add(lease);
          state = "in_progress";
        }
        break;
      }
      case "lease.released": {
        if (ev.lease_id) active.delete(ev.lease_id);
        // 報告で済みにした lease を後で閉じても、状態はもう決まっている
        if (ev.lease_id && finishedOpen.delete(ev.lease_id)) break;
        if (active.size > 0 || state === "cancelled") break;
        const reason = str(ev.payload.reason) ?? "";
        const startedAt = ev.lease_id ? workStartedAt.get(ev.lease_id) : undefined;
        // 作業開始の後に成果物が付いてから閉じられた (stopped) ものは、済み報告と同じ扱いにする
        const finished =
          FINISHED_RELEASE.has(reason) ||
          (reason === "stopped" && startedAt !== undefined && deliverableAt > startedAt);
        // 済まずに外れても、開いた PR があれば Worker のいない PR の決まりと同じくレビューにする
        const after: TaskState = finished
          ? gateDone(hasOpenPr() ? "review" : "done")
          : hasOpenPr()
            ? "review"
            : "interrupted";
        if (after === "interrupted" && !finished) gated = false;
        state = after;
        break;
      }
      case WORKER_TEXT_ARTIFACT_EVENT:
      case "artifact": {
        const anyRef = str(ev.payload.ref);
        const hasRef = anyRef !== null && /^https?:\/\//.test(anyRef);
        const hasPrivateText =
          ev.type === WORKER_TEXT_ARTIFACT_EVENT &&
          ev.lease_id !== null &&
          /^art_[0-9a-f]{16}$/.test(str(ev.payload.artifact_id) ?? "");
        if (hasRef || hasPrivateText) {
          hasDeliverable = true;
          deliverableAt = index;
        }
        // 関門で中断したタスクに後から成果物の URL が付いたら、関門が無ければ移っていた先へ移す
        if ((hasRef || hasPrivateText) && gated && active.size === 0 && state !== "cancelled") {
          if (state === "interrupted") {
            state = hasOpenPr() ? "review" : "done";
            gated = false;
          }
        }
        if (ev.payload.kind !== "pr") break;
        const ref = str(ev.payload.ref);
        const to = str(ev.payload.to);
        if (!ref || !to) break;
        prs.set(ref, to);
        if (active.size > 0 || state === "cancelled") break;
        const fromPr = fromPrs();
        if (fromPr) {
          state = fromPr;
          gated = false;
        }
        break;
      }
      case "task.cancelled": {
        state = "cancelled";
        break;
      }
      case "task.reopened": {
        // 報告して終えた後も lease を持っている Worker は付いたままで、次の報告でまた状態を決める
        for (const lease of finishedOpen) active.add(lease);
        finishedOpen.clear();
        state = active.size > 0 ? "in_progress" : "open";
        break;
      }
      case "task.state_seed": {
        // 状態機械を入れる前のタスクの状態を、出来事の続きとして引き継ぐ
        const to = TASK_STATES.find((s) => s === ev.payload.to);
        if (to) state = to;
        break;
      }
    }
  }
  return { state, reason: gated && state === "interrupted" ? "no_deliverable" : null };
}
