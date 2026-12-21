// health / summary
import type { SummaryResponse } from "@quartetto/core/pure/summary";
import { Hono } from "hono";
import { staleRefsForAgenda } from "../agenda-stale.js";
import { UNFINISHED_TASK_STATUS, now, parseJson } from "../db/helpers.js";
import type { Env } from "../env.js";
import { agentPoolSql } from "../pool-sql.js";
import { NEEDS_ATTENTION_STATES } from "./records.js";

/** GET /v1/summary の本体。Console の RPC (CN-05) からも同じ形を返す */
export async function buildSummary(db: D1Database): Promise<SummaryResponse> {
  // FIX-60: 6つの問い合わせは互いに独立なので並べて引く
  const [taskCounts, leaseRows, poolRows, prs, agendaRow, due, followupRow, memoryRow] =
    await Promise.all([
      db.prepare("SELECT status, n FROM task_status_counts").all<{ status: string; n: number }>(),
      db
        .prepare(
          `SELECT id, agent_id, project_id, task_id, acquired_at, external_ref FROM leases
         WHERE status = 'active' ORDER BY acquired_at`,
        )
        .all<{
          id: string;
          agent_id: string;
          project_id: string;
          task_id: string | null;
          acquired_at: string;
          external_ref: string;
        }>(),
      db
        .prepare(
          `SELECT p.id, p.capacity, p.paused_until,
           (SELECT COUNT(DISTINCT l.id) FROM leases l
             LEFT JOIN agents a ON a.id = l.agent_id
             LEFT JOIN providers pr ON pr.id = l.provider_id
             WHERE l.status = 'active' AND (${agentPoolSql("a")} = p.id OR pr.pool_id = p.id)) AS active
         FROM pool_state p ORDER BY p.id`,
        )
        .all<{
          id: string;
          capacity: number | null;
          paused_until: string | null;
          active: number;
        }>(),
      db
        .prepare(
          `SELECT a.ref, a.state, a.task_id, a.lease_id, a.updated_at FROM artifacts a WHERE a.kind = 'pr' AND a.state IN (${NEEDS_ATTENTION_STATES.map(() => "?").join(",")})`,
        )
        .bind(...NEEDS_ATTENTION_STATES)
        .all<{
          ref: string;
          state: string;
          task_id: string | null;
          lease_id: string | null;
          updated_at: string;
        }>(),
      db
        .prepare(
          "SELECT COUNT(*) AS open_questions FROM agenda WHERE status = 'open' AND kind = 'question_to_human'",
        )
        .first<{ open_questions: number }>(),
      db
        .prepare(
          "SELECT id, kind, content, ref, due_at FROM agenda WHERE status = 'open' AND due_at IS NOT NULL AND due_at <= ? ORDER BY due_at",
        )
        .bind(now())
        .all<{ id: string; kind: string; content: string; ref: string | null; due_at: string }>(),
      db
        .prepare("SELECT COUNT(*) AS n FROM agenda WHERE status = 'open' AND kind = 'followup'")
        .first<{ n: number }>(),
      db
        .prepare("SELECT COUNT(*) AS n FROM memories WHERE status = 'active'")
        .first<{ n: number }>(),
    ]);
  const stale = await staleRefsForAgenda(db, due.results);
  const dueItems = due.results.map((row) =>
    stale.has(row.id) ? { ...row, stale_refs: stale.get(row.id) } : row,
  );
  const tasks_by_status: Record<string, number> = {};
  for (const row of taskCounts.results) tasks_by_status[row.status] = row.n;
  const active_leases: SummaryResponse["active_leases"] = leaseRows.results.map((row) => ({
    id: row.id,
    agent_id: row.agent_id,
    project_id: row.project_id,
    task_id: row.task_id,
    acquired_at: row.acquired_at,
    external_ref: parseJson<Record<string, unknown>>(row.external_ref, {}),
  }));
  return {
    tasks_by_status,
    active_leases,
    pools: poolRows.results,
    prs_needing_attention: prs.results,
    agenda: { open_questions: agendaRow?.open_questions ?? 0, due: dueItems },
    unprocessed_instructions: followupRow?.n ?? 0,
    active_memories: memoryRow?.n ?? 0,
  };
}

export function systemRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.get("/summary", async (c) => {
    // 形は 6.8 の定義どおり。型は @quartetto/core で Hub と Console が共有する (FIX-06)
    return c.json(await buildSummary(c.env.DB));
  });

  return app;
}

export { parseJson };
