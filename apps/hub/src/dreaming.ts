import { generateId } from "@quartetto/core";
// dreaming (conductor-memory 3.3/6節)。Hub の cron から1日1回と、POST /v1/dreaming/run で頼まれたときに走る。
// 入力は Hub の記録だけ。重複の統合だけ自動で反映し、残りの提案は artifacts に登録して整理役が読む (memory-review.md)
import { type DreamingMemory, buildDreamingProposals } from "@quartetto/core/pure/dreaming";
import { now, stringifyJson } from "./db/helpers.js";
import type { Env } from "./env.js";
import { writeWaiting } from "./waiting-write.js";

function jstDate(d = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(d);
}

function jstTime(d = new Date()): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Tokyo",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(d);
}

export interface DreamingResult {
  ref: string;
  proposals: number;
  merged: number;
  already: boolean;
}

/** ref は既定で dreaming:<日付>。同じ ref の提案が既にあれば何もしない */
export async function runDreaming(
  env: Env,
  date = jstDate(),
  ref = `dreaming:${date}`,
): Promise<DreamingResult> {
  const existing = await env.DB.prepare(
    "SELECT id FROM artifacts WHERE kind = 'dreaming_proposal' AND ref = ?",
  )
    .bind(ref)
    .first<{ id: string }>();
  if (existing) return { ref, proposals: 0, merged: 0, already: true };

  const { results } = await env.DB.prepare(
    "SELECT id, scope, kind, content, source, source_kind, created_at, updated_at, last_used_at FROM memories WHERE status = 'active'",
  ).all<DreamingMemory>();
  // 前回の提案の作成時刻 (artifacts の kind 索引で最新1行だけ読む)
  const prev = await env.DB.prepare(
    "SELECT created_at FROM artifacts WHERE kind = 'dreaming_proposal' ORDER BY created_at DESC LIMIT 1",
  ).first<{ created_at: string }>();
  const proposals = buildDreamingProposals(results, {
    now: new Date(),
    since: prev?.created_at ?? null,
  });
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
  const pending = proposals.filter((p) => !p.auto);
  const id = generateId("artifact");
  await env.DB.prepare(
    "INSERT INTO artifacts (id, task_id, lease_id, kind, ref, state, data, created_at, updated_at) VALUES (?, NULL, NULL, 'dreaming_proposal', ?, ?, ?, ?, ?)",
  )
    .bind(
      id,
      ref,
      pending.length ? "needs_organizer" : "done",
      stringifyJson({ date, proposals, merged }),
      ts,
      ts,
    )
    .run();
  // CLAUDE.md への昇格はリポジトリへのコミットなので整理役ではなく Conductor が決める
  const promotions = pending.filter((p) => p.type === "promotion_candidate");
  if (promotions.length) {
    await writeWaiting(env, async (writeRow) => {
      await writeRow({
        kind: "agenda-insert",
        id: generateId("agenda"),
        agendaKind: "followup",
        content: `dreaming: CLAUDE.md への昇格の候補が${promotions.length}件あります（${ref} の artifact）。入れるか見送るかを Conductor が決めてください`,
        ref: `promotion:${ref.slice("dreaming:".length)}`,
        dueAt: null,
        options: JSON.stringify([]),
        createdAt: ts,
        updatedAt: ts,
      });
    });
  }
  return { ref, proposals: proposals.length, merged, already: false };
}

/** 頼まれた回。その日の cron の分 (dreaming:<日付>) が済んでいても、時刻つきの ref で洗い出す */
export async function runDreamingOnDemand(env: Env, at = new Date()): Promise<DreamingResult> {
  const date = jstDate(at);
  return runDreaming(env, date, `dreaming:${date}T${jstTime(at)}`);
}

/** 最新の提案の ref と作成時刻。整理役の見回りが2分ごとに読むので artifacts_kind_created で1行だけ読む */
export async function latestDreaming(
  env: Env,
): Promise<{ ref: string; created_at: string } | null> {
  return (
    (await env.DB.prepare(
      "SELECT ref, created_at FROM artifacts WHERE kind = 'dreaming_proposal' ORDER BY created_at DESC LIMIT 1",
    ).first<{ ref: string; created_at: string }>()) ?? null
  );
}

export async function handleDreamingScheduled(env: Env): Promise<void> {
  await runDreaming(env).catch(() => undefined);
}
