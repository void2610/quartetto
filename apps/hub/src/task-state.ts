// タスクの状態を、そのタスクの出来事から core の状態機械で決め直して書く (docs/design/task-state.md)
import { TASK_STATE_EVENT_TYPES, foldTaskStateDetail } from "@quartetto/core";
import { addEvent, now, parseJson } from "./db/helpers.js";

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
  // 成果物は state の無い登録では出来事にならないので、タスクに付いた http(s) の成果物を先頭の出来事として足して関門に数える
  const artifacts = await db
    .prepare(
      "SELECT kind, ref, lease_id FROM artifacts WHERE task_id = ? AND kind != 'pr' AND (ref LIKE 'http://%' OR ref LIKE 'https://%')",
    )
    .bind(taskId)
    .all<{ kind: string; ref: string; lease_id: string | null }>()
    .catch(() => ({ results: [] as { kind: string; ref: string; lease_id: string | null }[] }));
  const deliverables = artifacts.results.map((a) => ({
    type: "artifact",
    lease_id: a.lease_id,
    payload: { kind: a.kind, ref: a.ref },
  }));
  return foldTaskStateDetail([...deliverables, ...events]);
}

/** 状態機械を入れる前のタスクは出来事から今の状態にならないので、今の状態を task.state_seed で引き継ぐ (一度だけ流す) */
export async function seedTaskStates(db: D1Database): Promise<{ seeded: number; total: number }> {
  const tasks = await db
    .prepare("SELECT id, status FROM tasks")
    .all<{ id: string; status: string }>();
  let seeded = 0;
  for (const t of tasks.results) {
    if ((await foldFor(db, t.id)).state === t.status) continue;
    await addEvent(db, { taskId: t.id }, "task.state_seed", { to: t.status });
    seeded += 1;
  }
  return { seeded, total: tasks.results.length };
}

/** 出来事を足した後に呼ぶ。状態が変わったときだけ書き、経過に task.status を残す */
export async function recomputeTaskState(
  db: D1Database,
  taskId: string | null | undefined,
): Promise<void> {
  if (!taskId) return;
  const folded = await foldFor(db, taskId);
  const next = folded.state;
  const current = await db
    .prepare("SELECT status FROM tasks WHERE id = ?")
    .bind(taskId)
    .first<{ status: string }>();
  if (!current || current.status === next) return;
  await db
    .prepare("UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?")
    .bind(next, now(), taskId)
    .run();
  await addEvent(db, { taskId }, "task.status", {
    from: current.status,
    to: next,
    ...(folded.reason ? { reason: folded.reason } : {}),
  });
}

/**
 * 人間の返事を待っているかを出来事に写す。待ちは2つの出どころがある:
 * タスクの data.waiting_on が human（人の手の作業）と、ref がそのタスクの開いた question_to_human（判断のカード）。
 * どちらかが残っている間は待ち、すべて無くなったら答えとする。出来事の最後が今の待ちと食い違うときだけ足す
 */
export async function syncHumanWait(
  db: D1Database,
  taskId: string | null | undefined,
): Promise<void> {
  if (!taskId?.startsWith("tsk_")) return;
  const task = await db
    .prepare("SELECT data FROM tasks WHERE id = ?")
    .bind(taskId)
    .first<{ data: string }>();
  if (!task) return;
  const card = await db
    .prepare(
      "SELECT 1 AS x FROM agenda WHERE ref = ? AND kind = 'question_to_human' AND status = 'open' LIMIT 1",
    )
    .bind(taskId)
    .first();
  const waiting =
    parseJson<Record<string, unknown>>(task.data, {}).waiting_on === "human" || card !== null;
  const last = await db
    .prepare(
      "SELECT type FROM events WHERE task_id = ? AND type IN ('task.human_request', 'task.human_answered') ORDER BY seq DESC LIMIT 1",
    )
    .bind(taskId)
    .first<{ type: string }>();
  const recorded = last?.type === "task.human_request";
  if (waiting !== recorded) {
    await addEvent(db, { taskId }, waiting ? "task.human_request" : "task.human_answered", {});
  }
  await recomputeTaskState(db, taskId);
}
