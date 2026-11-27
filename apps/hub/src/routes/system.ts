// health / summary / context / tailscale (6.8, 6.9, H-08)
import { Hono } from "hono";
import { addEvent, now, parseJson } from "../db/helpers.js";
import type { Env } from "../env.js";
import { ApiError } from "../errors.js";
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

export function systemRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.get("/summary", async (c) => {
    const db = c.env.DB;
    const taskCounts = await db
      .prepare("SELECT status, COUNT(*) AS n FROM tasks GROUP BY status")
      .all<{ status: string; n: number }>();
    const tasks_by_status: Record<string, number> = {};
    for (const row of taskCounts.results) tasks_by_status[row.status] = row.n;
    const activeLeases = await db
      .prepare(
        `SELECT l.id, l.executor_id, l.project_id, l.task_id, l.acquired_at, t.title FROM leases l
         LEFT JOIN tasks t ON t.id = l.task_id
         WHERE l.status = 'active' ORDER BY l.acquired_at`,
      )
      .all<Record<string, unknown>>();
    const pools = await db.prepare("SELECT * FROM pools ORDER BY id").all();
    const prs = await db
      .prepare(
        `SELECT a.ref, a.state, a.task_id FROM artifacts a WHERE a.kind = 'pr' AND a.state IN (${NEEDS_ATTENTION_STATES.map(() => "?").join(",")})`,
      )
      .bind(...NEEDS_ATTENTION_STATES)
      .all<{ ref: string; state: string; task_id: string | null }>();
    const agendaRow = await db
      .prepare(
        "SELECT COUNT(*) AS open_questions FROM agenda WHERE status = 'open' AND kind = 'question_to_human'",
      )
      .first<{ open_questions: number }>();
    const due = await db
      .prepare(
        "SELECT id, kind, content, due_at FROM agenda WHERE status = 'open' AND due_at IS NOT NULL AND due_at <= ? ORDER BY due_at",
      )
      .bind(now())
      .all();
    return c.json({
      tasks_by_status,
      active_leases: activeLeases.results,
      pools: pools.results,
      prs_needing_attention: prs.results,
      agenda: { open_questions: agendaRow?.open_questions ?? 0, due: due.results },
    });
  });

  app.get("/context", async (c) => {
    const url = new URL(c.req.url);
    const maxChars = Number(url.searchParams.get("max_chars") ?? "8000") || 8000;
    const { text, truncated } = await buildContext(c.env.DB, maxChars);
    return c.json({ text, generated_at: now(), truncated });
  });

  // Tailscale の一時キー発行 (H-08, 12.1)。発行は1分に1回まで。
  app.post("/tailscale/auth-key", async (c) => {
    const db = c.env.DB;
    const last = await db
      .prepare(
        "SELECT created_at FROM events WHERE type = 'tailscale.key_issued' ORDER BY seq DESC LIMIT 1",
      )
      .first<{ created_at: string }>();
    if (last && Date.now() - Date.parse(last.created_at) < 60_000) {
      throw new ApiError("rate_limited", "tailscale auth key was issued less than a minute ago");
    }
    const clientId = c.env.TS_OAUTH_CLIENT_ID;
    const clientSecret = c.env.TS_OAUTH_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      throw new ApiError("internal", "Tailscale OAuth client is not configured");
    }
    const base = c.env.TS_API_BASE ?? "https://api.tailscale.com";
    const tokenRes = await fetch(`${base}/api/v2/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "client_credentials",
      }),
    });
    if (!tokenRes.ok) throw new ApiError("internal", `tailscale oauth failed: ${tokenRes.status}`);
    const token = (await tokenRes.json()) as { access_token: string };
    const keyRes = await fetch(`${base}/api/v2/tailnet/-/keys`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token.access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        capabilities: {
          devices: {
            create: {
              reusable: false,
              ephemeral: true,
              preauthorized: true,
              tags: ["tag:quartetto-conductor"],
            },
          },
        },
        expirySeconds: 600,
      }),
    });
    if (!keyRes.ok)
      throw new ApiError("internal", `tailscale key creation failed: ${keyRes.status}`);
    const created = (await keyRes.json()) as { key: string; expires?: string };
    const expiresAt = created.expires ?? new Date(Date.now() + 600_000).toISOString();
    // キーの値は記録しない (H-08)
    await addEvent(db, {}, "tailscale.key_issued", { expires_at: expiresAt });
    c.header("Cache-Control", "no-store");
    return c.json({ key: created.key, expires_at: expiresAt });
  });

  return app;
}

export { parseJson };
