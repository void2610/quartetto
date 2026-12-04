// 終わった (finished) Worker の lease が、閉じも次の指示も無いまま残るのを見張る。
// finished の起こしは状態が変わったときの1回だけなので、Conductor が見落とすと lease が
// 実行中のまま何時間も残る。FINISHED_IDLE_MS 続いたら、閉じるか次を渡すかを決めさせる
import { state } from "./state.js";

/** finished のまま、閉じも次の指示も無いとみなす長さ */
export const FINISHED_IDLE_MS = 30 * 60_000;

/** Worker へ次の指示 (qt_exec_send の文・承認・拒否) を送った時刻を残す */
export function noteExecInstruction(leaseId: string, now: Date): void {
  state.execInstructedAt = { ...state.execInstructedAt, [leaseId]: now.toISOString() };
}

/**
 * 記録した状態が finished で、その時刻 (と最後の指示の時刻の遅いほう) から FINISHED_IDLE_MS を過ぎていれば、
 * 過ぎた分数を返す。finished でない・まだ短いなら null
 */
export function finishedIdleMinutes(leaseId: string, now: Date): number | null {
  const cached = state.execStatusCache[leaseId];
  if (cached?.state !== "finished" || !cached.since) return null;
  const since = Date.parse(cached.since);
  const instructed = Date.parse(state.execInstructedAt[leaseId] ?? "");
  const from = Number.isFinite(instructed) ? Math.max(since, instructed) : since;
  if (!Number.isFinite(from)) return null;
  const elapsed = now.getTime() - from;
  if (elapsed < FINISHED_IDLE_MS) return null;
  return Math.floor(elapsed / 60_000);
}

/** 起こしの文面。lease・実行先・タスクの題と、閉じるか次を渡すかを決めるよう書く */
export function finishedIdleText(
  lease: { id: string; executor_id: string; task_id: string | null },
  taskTitle: string | null,
  minutes: number,
): string {
  const task = lease.task_id
    ? `${taskTitle ?? "（題を取れず）"}（${lease.task_id}）`
    : "タスク無し";
  return `${lease.id}（${lease.executor_id}）が finished のまま ${minutes} 分、閉じも次の指示もありません。タスク：${task}。報告を確かめて qt_exec_close で閉じるか、qt_exec_send / qt_exec_assign で次を渡すかを決める`;
}
