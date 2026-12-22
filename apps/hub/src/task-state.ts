// タスクの状態を、そのタスクの出来事から core の状態機械で決め直して書く (docs/design/task-state.md)
import { TASK_STATE_EVENT_TYPES, foldTaskState } from "@quartetto/core";
import { addEvent, now, parseJson } from "./db/helpers.js";
import { type TaskRowWriter, type TaskWriteEnv, writeTask } from "./task-write.js";

async function foldFor(db: D1Database, taskId: string) {
  const types = TASK_STATE_EVENT_TYPES;
  const rows = await db
    .prepare(
      `SELECT type, lease_id, payload FROM events WHERE task_id = ? AND type IN (${types.map(() => "?").join(", ")}) ORDER BY seq`,
    )
    .bind(taskId, ...types)
    .all<{ type: string; lease_id: string | null; payload: string }>();
  const events = rows.results.map((r) => ({
    type: r.type,
    lease_id: r.lease_id,
    payload: parseJson<Record<string, unknown>>(r.payload, {}),
  }));
  // 成果物は state の無い登録では出来事にならないので、タスクに付いた http(s) の成果物を先頭の出来事として足して関門に数える。
  const { results: artifacts } = await db
    .prepare(
      "SELECT kind, ref, lease_id FROM artifacts WHERE task_id = ? AND kind != 'pr' AND (ref LIKE 'http://%' OR ref LIKE 'https://%')",
    )
    .bind(taskId)
    .all<{ kind: string; ref: string; lease_id: string | null }>();
  const deliverables = artifacts.map(({ kind, ref, lease_id }) => ({
    type: "artifact",
    lease_id,
    payload: { kind, ref },
  }));
  return foldTaskState([...deliverables, ...events]);
}

/** 出来事を足した後に呼ぶ。状態が変わったときだけ書き、経過に task.status を残す */
export async function recomputeTaskState(
  env: TaskWriteEnv,
  taskId: string | null | undefined,
  writeRow?: TaskRowWriter,
): Promise<void> {
  if (!taskId) return;
  // 状態が変われば writeTask が ConsoleInbox へ知らせる。呼び出し側の writeTask の中ならそちらに任せる
  if (writeRow) return recomputeTaskStateWith(env.DB, taskId, writeRow);
  return writeTask(env, (w) => recomputeTaskStateWith(env.DB, taskId, w));
}

async function recomputeTaskStateWith(
  db: D1Database,
  taskId: string,
  writeRow: TaskRowWriter,
): Promise<void> {
  const folded = await foldFor(db, taskId);
  const next = folded.state;
  const current = await db
    .prepare("SELECT status FROM tasks WHERE id = ?")
    .bind(taskId)
    .first<{ status: string }>();
  if (!current) return;
  if (current.status === next) return;
  await writeRow({ kind: "status", id: taskId, status: next, updatedAt: now() });
  await addEvent(db, { taskId }, "task.status", {
    from: current.status,
    to: next,
    ...(folded.reason ? { reason: folded.reason } : {}),
  });
}
