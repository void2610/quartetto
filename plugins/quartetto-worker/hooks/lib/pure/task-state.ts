// タスクの状態は Conductor が手で付けず、出来事を古い順にたどって Hub が決める (docs/design/task-state.md)

export type TaskState =
  | "open"
  | "in_progress"
  | "waiting"
  | "review"
  | "done"
  | "interrupted"
  | "cancelled";

/** 状態を動かす出来事の種類。Hub の events.type と同じ名前 */
export const TASK_STATE_EVENT_TYPES = [
  "lease.acquired",
  "lease.released",
  "worker.status",
  "artifact",
  "task.human_request",
  "task.human_answered",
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
  /** 完了の関門で中断にしたときだけ "no_deliverable" */
  reason: string | null;
}

/** 出来事を古い順にたどって、いまの状態を返す。出来事が無ければ未着手 */
export function foldTaskState(events: readonly TaskStateEvent[]): TaskState {
  return foldTaskStateDetail(events).state;
}

/** foldTaskState に、中断の理由 (成果物の URL が無いための完了の関門) も返す版 */
export function foldTaskStateDetail(events: readonly TaskStateEvent[]): FoldTaskStateResult {
  let state: TaskState = "open";
  let beforeHuman: TaskState | null = null;
  const active = new Set<string>();
  // 報告して終えたが、使い回しのため lease は開いたままの Worker
  const finishedOpen = new Set<string>();
  const prs = new Map<string, string>();
  // 成果物の URL (http(s) の ref を持つ artifact) がタスクに付いたか
  let hasDeliverable = false;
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

  for (const ev of events) {
    switch (ev.type) {
      case "lease.acquired": {
        if (ev.lease_id) active.add(ev.lease_id);
        state = "in_progress";
        beforeHuman = null;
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
          const after: TaskState = gateDone(hasOpenPr() ? "review" : "done");
          if (state === "waiting") {
            beforeHuman = after;
            break;
          }
          state = after;
        } else if (str(ev.payload.state) === "working" && finishedOpen.has(lease)) {
          // 終えた Worker にまた作業を渡すと、ふたたび作業中に戻る
          finishedOpen.delete(lease);
          active.add(lease);
          if (state !== "waiting") state = "in_progress";
        }
        break;
      }
      case "lease.released": {
        if (ev.lease_id) active.delete(ev.lease_id);
        // 報告で済みにした lease を後で閉じても、状態はもう決まっている
        if (ev.lease_id && finishedOpen.delete(ev.lease_id)) break;
        if (active.size > 0 || state === "cancelled") break;
        const reason = str(ev.payload.reason) ?? "";
        const finished = FINISHED_RELEASE.has(reason);
        // 済まずに外れても、開いた PR があれば Worker のいない PR の決まりと同じくレビューにする
        const after: TaskState = hasOpenPr()
          ? "review"
          : finished
            ? gateDone("done")
            : "interrupted";
        if (after === "interrupted" && !finished) gated = false;
        // 人間への頼みは答えが来るまで残す。Worker が外れた結果は答えの後に移る先として覚える
        if (state === "waiting") {
          beforeHuman = after;
          break;
        }
        state = after;
        break;
      }
      case "artifact": {
        const anyRef = str(ev.payload.ref);
        if (anyRef && /^https?:\/\//.test(anyRef)) hasDeliverable = true;
        // 関門で中断したタスクに後から成果物の URL が付いたら、関門が無ければ移っていた先へ移す
        if (
          anyRef &&
          /^https?:\/\//.test(anyRef) &&
          gated &&
          active.size === 0 &&
          state !== "cancelled"
        ) {
          const after: TaskState = hasOpenPr() ? "review" : "done";
          if (state === "interrupted") {
            state = after;
            gated = false;
          } else if (state === "waiting" && beforeHuman === "interrupted") {
            beforeHuman = after;
            gated = false;
          }
        }
        if (ev.payload.kind !== "pr") break;
        const ref = str(ev.payload.ref);
        const to = str(ev.payload.to);
        if (!ref || !to) break;
        prs.set(ref, to);
        if (active.size > 0 || state === "cancelled") break;
        if (state === "waiting") {
          const fromPr = fromPrs();
          if (fromPr) {
            beforeHuman = fromPr;
            gated = false;
          }
          break;
        }
        {
          const fromPr = fromPrs();
          if (fromPr) {
            state = fromPr;
            gated = false;
          }
        }
        break;
      }
      case "task.human_request": {
        if (state === "cancelled" || state === "waiting") break;
        beforeHuman = state;
        state = "waiting";
        break;
      }
      case "task.human_answered": {
        if (state !== "waiting") break;
        state = active.size > 0 ? "in_progress" : (beforeHuman ?? "open");
        beforeHuman = null;
        break;
      }
      case "task.cancelled": {
        state = "cancelled";
        beforeHuman = null;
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
        const to = str(ev.payload.to);
        if (to) state = to as TaskState;
        break;
      }
    }
  }
  return { state, reason: gated && state === "interrupted" ? "no_deliverable" : null };
}
