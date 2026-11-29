// health / summary / context (6.8, 6.9)
import type { SummaryResponse } from "@quartetto/core/pure/summary";
import { Hono } from "hono";
import { now, parseJson } from "../db/helpers.js";
import type { Env } from "../env.js";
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

  // 1. 有効な global の decision と preference (新しい順、最大30件)
  const memories = await db
    .prepare(
      "SELECT kind, content, quote, source, created_at FROM memories WHERE scope = 'global' AND status = 'active' AND kind IN ('decision','preference') ORDER BY created_at DESC LIMIT 30",
    )
    .all<{
      kind: string;
      content: string;
      quote: string | null;
      source: string;
      created_at: string;
    }>();
  if (memories.results.length) {
    const lines = memories.results.map((m) => {
      const quote = m.source === "user" && m.quote ? ` — "${m.quote}"` : "";
      return `- [${m.kind}] ${m.content} (${m.created_at.slice(0, 10)})${quote}`;
    });
    sections.push(`## 決定と好み\n${lines.join("\n")}`);
  }

  // 2. 有効な lease (実行先、プロジェクト、タスクのタイトル、取得時刻) と、停止中の pool
  const leases = await db
    .prepare(
      `SELECT l.executor_id, l.project_id, l.acquired_at, t.title FROM leases l
       LEFT JOIN tasks t ON t.id = l.task_id
       WHERE l.status = 'active' ORDER BY l.acquired_at`,
    )
    .all<{ executor_id: string; project_id: string; acquired_at: string; title: string | null }>();
  const pausedPools = await db
    .prepare(
      "SELECT id, paused_until FROM pools WHERE paused_until IS NOT NULL AND paused_until > ?",
    )
    .bind(now())
    .all<{ id: string; paused_until: string }>();
  if (leases.results.length || pausedPools.results.length) {
    const lines = leases.results.map(
      (l) =>
        `- ${l.title ?? "(タスクなし)"} — ${l.executor_id} / ${l.project_id} / ${l.acquired_at}`,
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
      "SELECT title, status, updated_at FROM tasks WHERE status NOT IN ('done','cancelled') ORDER BY updated_at DESC LIMIT 30",
    )
    .all<{ title: string; status: string; updated_at: string }>();
  if (openTasks.results.length) {
    const lines = openTasks.results.map((t) => `- ${t.title} — ${t.status} / ${t.updated_at}`);
    sections.push(`## 進行中のタスク\n${lines.join("\n")}`);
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
  const [taskCounts, leaseRows, poolRows, prs, agendaRow, due] = await Promise.all([
    db
      .prepare("SELECT status, COUNT(*) AS n FROM tasks GROUP BY status")
      .all<{ status: string; n: number }>(),
    db
      .prepare(
        `SELECT id, executor_id, project_id, task_id, acquired_at, external_ref FROM leases
         WHERE status = 'active' ORDER BY acquired_at`,
      )
      .all<{
        id: string;
        executor_id: string;
        project_id: string;
        task_id: string | null;
        acquired_at: string;
        external_ref: string;
      }>(),
    db
      .prepare(
        `SELECT p.id, p.capacity, p.paused_until,
           (SELECT COUNT(*) FROM leases l JOIN executors e ON e.id = l.executor_id
            WHERE l.status = 'active' AND e.pool_id = p.id) AS active
         FROM pools p ORDER BY p.id`,
      )
      .all<{ id: string; capacity: number | null; paused_until: string | null; active: number }>(),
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
        "SELECT id, kind, content, due_at FROM agenda WHERE status = 'open' AND due_at IS NOT NULL AND due_at <= ? ORDER BY due_at",
      )
      .bind(now())
      .all<{ id: string; kind: string; content: string; due_at: string }>(),
  ]);
  const tasks_by_status: Record<string, number> = {};
  for (const row of taskCounts.results) tasks_by_status[row.status] = row.n;
  const active_leases: SummaryResponse["active_leases"] = leaseRows.results.map((row) => ({
    id: row.id,
    executor_id: row.executor_id,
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
    agenda: { open_questions: agendaRow?.open_questions ?? 0, due: due.results },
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
