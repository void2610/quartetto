// health / summary / context (6.8, 6.9)
import type { SummaryResponse } from "@quartetto/core/pure/summary";
import { Hono } from "hono";
import { staleRefsForAgenda } from "../agenda-stale.js";
import { UNFINISHED_TASK_STATUS, now, parseJson } from "../db/helpers.js";
import type { Env } from "../env.js";
import { agentPoolSql } from "../pool-sql.js";
import { NEEDS_ATTENTION_STATES } from "./records.js";

export function buildContextText(
  db: D1Database,
  maxChars: number,
): Promise<{ text: string; truncated: boolean }> {
  return buildContext(db, maxChars);
}

async function buildContext(
  db: D1Database,
  maxChars: number,
): Promise<{ text: string; truncated: boolean }> {
  const sections: string[] = [];

  // 1. 記憶の索引 (conductor-memory 3.4/3.5): active な decision/preference/lesson と全 scope の fact を
  // 1件1行 (ID・kind・scope・更新日・出所の種別) で、新しい順に最大30件かつ1600字まで。落とした件数は明記する
  const memories = await db
    .prepare(
      "SELECT id, kind, scope, content, quote, source, source_kind, updated_at FROM memories WHERE status = 'active' AND kind IN ('decision','preference','lesson','fact') ORDER BY updated_at DESC LIMIT 50",
    )
    .all<{
      id: string;
      kind: string;
      scope: string;
      content: string;
      quote: string | null;
      source: string;
      source_kind: string | null;
      updated_at: string;
    }>();
  if (memories.results.length) {
    const allLines = memories.results.map((m) => {
      const quote = m.source === "user" && m.quote ? ` — "${m.quote}"` : "";
      const sk = m.source_kind ?? (m.source === "user" ? "human" : "system");
      return `- [${m.kind}] ${m.id} (${m.scope}) ${m.content} (${m.updated_at.slice(0, 10)}, ${sk})${quote}`;
    });
    const lines: string[] = [];
    let used = 0;
    for (const line of allLines) {
      if (lines.length >= 30 || used + line.length + 1 > 1600) break;
      lines.push(line);
      used += line.length + 1;
    }
    const dropped = allLines.length - lines.length;
    if (dropped > 0) lines.push(`- (ほか ${dropped} 件は索引の上限で省略)`);
    sections.push(`## 記憶の索引\n${lines.join("\n")}`);
  }

  // 2. 有効な lease (エージェント、プロジェクト、タスクのタイトル、取得時刻) と、停止中の pool
  const leases = await db
    .prepare(
      `SELECT l.agent_id, l.project_id, l.acquired_at, t.title FROM leases l
       LEFT JOIN tasks t ON t.id = l.task_id
       WHERE l.status = 'active' ORDER BY l.acquired_at`,
    )
    .all<{ agent_id: string; project_id: string; acquired_at: string; title: string | null }>();
  const pausedPools = await db
    .prepare(
      "SELECT id, paused_until FROM pool_state WHERE paused_until IS NOT NULL AND paused_until > ?",
    )
    .bind(now())
    .all<{ id: string; paused_until: string }>();
  if (leases.results.length || pausedPools.results.length) {
    const lines = leases.results.map(
      (l) => `- ${l.title ?? "(タスクなし)"} — ${l.agent_id} / ${l.project_id} / ${l.acquired_at}`,
    );
    for (const p of pausedPools.results)
      lines.push(`- pool ${p.id} は ${p.paused_until} まで停止中`);
    sections.push(`## 実行中の lease\n${lines.join("\n")}`);
  }

  // 3. 対応が必要な PR
  const prs = await db
    .prepare(
      `SELECT a.ref, a.state FROM artifacts a WHERE a.kind = 'pr' AND a.state IN (${NEEDS_ATTENTION_STATES.map(() => "?").join(",")}) ORDER BY a.updated_at DESC`,
    )
    .bind(...NEEDS_ATTENTION_STATES)
    .all<{ ref: string; state: string }>();
  if (prs.results.length) {
    sections.push(
      `## 対応が必要な PR\n${prs.results.map((p) => `- ${p.ref} — ${p.state}`).join("\n")}`,
    );
  }

  // 4. 人間への未回答の質問
  const questions = await db
    .prepare(
      "SELECT content FROM agenda WHERE kind = 'question_to_human' AND status = 'open' ORDER BY created_at",
    )
    .all<{ content: string }>();
  if (questions.results.length) {
    sections.push(`## 人間への質問\n${questions.results.map((q) => `- ${q.content}`).join("\n")}`);
  }

  // 5. 期限が来た agenda
  const due = await db
    .prepare(
      "SELECT content, due_at FROM agenda WHERE status = 'open' AND due_at IS NOT NULL AND due_at <= ? ORDER BY due_at",
    )
    .bind(now())
    .all<{ content: string; due_at: string }>();
  if (due.results.length) {
    sections.push(
      `## 期限が来た agenda\n${due.results.map((a) => `- ${a.content} (${a.due_at})`).join("\n")}`,
    );
  }

  // 6. 状態ラベルが done / cancelled 以外のタスク (更新の新しい順、最大30件)
  const openTasks = await db
    .prepare(
      `SELECT title, status, updated_at FROM tasks WHERE ${UNFINISHED_TASK_STATUS} ORDER BY +updated_at DESC LIMIT 30`,
    )
    .all<{ title: string; status: string; updated_at: string }>();
  if (openTasks.results.length) {
    const lines = openTasks.results.map((t) => `- ${t.title} — ${t.status} / ${t.updated_at}`);
    sections.push(`## 進行中のタスク\n${lines.join("\n")}`);
  }

  // 6.5 未処理の依頼 (open な followup) の件数と本文
  const followups = await db
    .prepare(
      "SELECT content FROM agenda WHERE kind = 'followup' AND status = 'open' ORDER BY created_at LIMIT 30",
    )
    .all<{ content: string }>();
  if (followups.results.length) {
    sections.push(
      `## 未処理の依頼 (${followups.results.length}件)\n${followups.results.map((a) => `- ${a.content}`).join("\n")}`,
    );
  }

  // 6.6 直近の成果物 (最大10件)
  const artifacts = await db
    .prepare("SELECT kind, ref, task_id FROM artifacts ORDER BY updated_at DESC LIMIT 10")
    .all<{ kind: string; ref: string; task_id: string | null }>();
  if (artifacts.results.length) {
    sections.push(
      `## 直近の成果物\n${artifacts.results.map((a) => `- [${a.kind}] ${a.ref}${a.task_id ? ` (${a.task_id})` : ""}`).join("\n")}`,
    );
  }

  // 7. 前日の journal
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const jst = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(yesterday);
  const journal = await db
    .prepare("SELECT summary FROM journal WHERE date = ?")
    .bind(jst)
    .first<{ summary: string }>();
  if (journal) sections.push(`## 前日のまとめ (${jst})\n${journal.summary}`);

  // max_chars を超える場合は下の節から切り詰める
  let truncated = false;
  while (sections.length > 1 && sections.join("\n\n").length > maxChars) {
    sections.pop();
    truncated = true;
  }
  let text = sections.join("\n\n");
  if (text.length > maxChars) {
    text = text.slice(0, maxChars);
    truncated = true;
  }
  return { text, truncated };
}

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
    // 形は 6.8 の定義どおり。型は @quartetto/core で Hub と mod が共有する (FIX-06)
    return c.json(await buildSummary(c.env.DB));
  });

  app.get("/context", async (c) => {
    const url = new URL(c.req.url);
    const maxChars = Number(url.searchParams.get("max_chars") ?? "8000") || 8000;
    const { text, truncated } = await buildContext(c.env.DB, maxChars);
    return c.json({ text, generated_at: now(), truncated });
  });

  // Tailscale の一時キー発行は廃止 (FIX-03)。接続は SSH 中継 (qt-relay) へ移行する

  return app;
}

export { parseJson };
