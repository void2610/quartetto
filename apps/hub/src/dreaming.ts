import { generateId } from "@quartetto/core";
// 日次の dreaming (conductor-memory 3.3/6節)。Hub の cron から1日1回だけ走る。
// 入力は Hub の記録だけ。重複の統合だけ自動で反映し、矛盾と昇格は提案として artifacts に登録し
// question_to_human のカードで人間に見せる (承認後に Conductor が反映する)。
import { type DreamingMemory, buildDreamingProposals } from "@quartetto/core/pure/dreaming";
import { now, stringifyJson } from "./db/helpers.js";
import type { Env } from "./env.js";

function jstDate(d = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(d);
}

export async function runDreaming(
  env: Env,
  date = jstDate(),
): Promise<{ proposals: number; merged: number; already: boolean }> {
  const ref = `dreaming:${date}`;
  const existing = await env.DB.prepare(
    "SELECT id FROM artifacts WHERE kind = 'dreaming_proposal' AND ref = ?",
  )
    .bind(ref)
    .first<{ id: string }>();
  if (existing) return { proposals: 0, merged: 0, already: true };

  const { results } = await env.DB.prepare(
    "SELECT id, scope, kind, content, source_kind, created_at, updated_at, last_used_at FROM memories WHERE status = 'active'",
  ).all<DreamingMemory>();
  const proposals = buildDreamingProposals(results, { now: new Date() });
  const ts = now();
  let merged = 0;
  // 重複の統合だけ自動反映: 古いほうを superseded にする (物理削除はしない)
  for (const p of proposals) {
    if (p.type === "merge_duplicate") {
      await env.DB.prepare(
        "UPDATE memories SET status = 'superseded', updated_at = ? WHERE id = ? AND status = 'active'",
      )
        .bind(ts, p.dropId)
        .run();
      merged += 1;
    }
  }
  const approval = proposals.filter((p) => !p.auto);
  const id = generateId("artifact");
  await env.DB.prepare(
    "INSERT INTO artifacts (id, task_id, lease_id, kind, ref, state, data, created_at, updated_at) VALUES (?, NULL, NULL, 'dreaming_proposal', ?, ?, ?, ?, ?)",
  )
    .bind(
      id,
      ref,
      approval.length ? "needs_approval" : "done",
      stringifyJson({ date, proposals, merged }),
      ts,
      ts,
    )
    .run();
  if (approval.length) {
    const agendaId = generateId("agenda");
    await env.DB.prepare(
      "INSERT INTO agenda (id, kind, content, ref, due_at, status, options, created_at, updated_at) VALUES (?, 'question_to_human', ?, ?, NULL, 'open', ?, ?, ?)",
    )
      .bind(
        agendaId,
        `dreaming: 矛盾・昇格の提案が${approval.length}件あります (重複${merged}件は自動で統合済み)`,
        ref,
        JSON.stringify(["承認する", "見送る"]),
        ts,
        ts,
      )
      .run();
  }
  return { proposals: proposals.length, merged, already: false };
}

export async function handleDreamingScheduled(env: Env): Promise<void> {
  await runDreaming(env).catch(() => undefined);
}
