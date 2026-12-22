import { notifyConsoleView } from "./console-inbox.js";
import type { Env } from "./env.js";
import { recomputeTaskState } from "./task-state.js";

// Runner は数秒ごとに生存を報告するので、これだけ途絶えていれば停止の確認を待てない
export const ABANDONED_CANCEL_MS = 15 * 60_000;

type Row = {
  request_id: string;
  lease_id: string;
  task_id: string;
  version: number;
  status: string;
  updated_at: string;
};

/** 取り消しを受けたまま Runner が戻らない作業を、Hub 側で取り消し済みにして lease を返す */
export async function releaseAbandonedCancels(env: Env, nowMs = Date.now()) {
  const db = env.DB;
  const cutoff = new Date(nowMs - ABANDONED_CANCEL_MS).toISOString();
  const { results } = await db
    .prepare(
      `SELECT s.request_id,s.lease_id,s.task_id,s.version,s.status,s.updated_at
       FROM worker_starts s LEFT JOIN runner_nodes r ON r.host_id=s.host_id
       WHERE s.control='cancel' AND s.status IN ('starting','running','held')
       AND s.lease_id IS NOT NULL AND s.updated_at<? AND (r.checked_at IS NULL OR r.checked_at<?)
       LIMIT 20`,
    )
    .bind(cutoff, cutoff)
    .all<Row>();
  const ts = new Date(nowMs).toISOString();
  let released = 0;
  for (const row of results) {
    const guard = "request_id=? AND version=? AND status=? AND updated_at=? AND control='cancel'";
    const params = [row.request_id, row.version, row.status, row.updated_at];
    const condition = `EXISTS (SELECT 1 FROM worker_starts WHERE ${guard})`;
    const event = (type: string, payload: unknown) =>
      db
        .prepare(`INSERT INTO events(task_id,lease_id,type,payload,created_at)
          SELECT ?,?,?,?,? WHERE ${condition}`)
        .bind(row.task_id, row.lease_id, type, JSON.stringify(payload), ts, ...params);
    const outcome = await db.batch([
      db
        .prepare(`UPDATE leases SET status='released',released_at=?,release_reason='cancelled',
          updated_at=? WHERE id=? AND status='active' AND ${condition}`)
        .bind(ts, ts, row.lease_id, ...params),
      event("worker.status", {
        state: "failed",
        source: "hub",
        request_id: row.request_id,
        reason: "runner_absent",
      }),
      event("lease.released", { reason: "cancelled" }),
      db
        .prepare(`UPDATE worker_starts SET status='failed',reason='cancelled',
          version=version+1,updated_at=? WHERE ${guard}`)
        .bind(ts, ...params),
    ]);
    if (!outcome.at(-1)?.meta.changes) continue;
    released++;
    await recomputeTaskState(env, row.task_id);
  }
  if (released) await notifyConsoleView(env);
  return released;
}
