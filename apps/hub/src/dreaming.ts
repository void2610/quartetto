import { generateId } from "@quartetto/core";
// 手動の見直し。重複だけを統合し、判断が必要な候補は Console と MCP が読む共通の一覧に入れる。
import { type DreamingMemory, buildDreamingProposals } from "@quartetto/core/pure/dreaming";
import { now, stringifyJson } from "./db/helpers.js";
import type { Env } from "./env.js";

function jstDate(d = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(d);
}

function jstTime(d = new Date()): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Tokyo",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    fractionalSecondDigits: 3,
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
  const proposals = buildDreamingProposals(results);
  const ts = now();
  const byId = new Map(results.map((m) => [m.id, m]));
  const drops: { id: string; keep: string }[] = [];
  const reviews: {
    id: string;
    kind: string;
    scope: string;
    ids: string[];
    title: string;
    why: string;
  }[] = [];
  const mentioned = new Set<string>();
  // 優先順は重複、食い違い、未使用。1 件の記憶について同時に複数の判断を求めない。
  for (const p of proposals) {
    if (p.type === "merge_duplicate") {
      drops.push({ id: p.dropId, keep: p.keepId });
      mentioned.add(p.dropId);
      continue;
    }
    const ids = p.type === "conflict" ? [...p.ids] : [p.memoryId];
    if (ids.some((id) => mentioned.has(id))) continue;
    // conflict の選択肢は古い方、新しい方の順。取得順に依存させない。
    ids.sort((a, b) => {
      const left = byId.get(a)?.created_at ?? "";
      const right = byId.get(b)?.created_at ?? "";
      return left.localeCompare(right) || a.localeCompare(b);
    });
    const first = byId.get(ids[0] ?? "");
    if (!first) continue;
    reviews.push({
      id: generateId("memoryReview"),
      kind: p.type,
      scope: first.scope,
      ids,
      title: p.type === "conflict" ? "記憶の食い違い" : "最近使われていない記憶",
      why:
        p.type === "conflict"
          ? p.reason
          : "30 日以上参照されていません。今も必要か確認してください。",
    });
    for (const id of ids) mentioned.add(id);
  }

  const artifactId = generateId("artifact");
  // 同じ ref が同時に届いた場合も先着の実行だけが変更できるよう、1 回の batch で確定する。
  const db = env.DB;
  const [claim, merged] = await db.batch([
    db
      .prepare(`INSERT INTO artifacts(id,kind,ref,state,data,created_at,updated_at)
      VALUES (?,'dreaming_proposal',?,'done',?,?,?) ON CONFLICT(kind,ref) DO NOTHING`)
      .bind(artifactId, ref, stringifyJson({ date, proposals, trigger: "now" }), ts, ts),
    db
      .prepare(`UPDATE memories SET status='superseded',updated_at=?
      WHERE status='active' AND EXISTS(SELECT 1 FROM artifacts WHERE id=?)
        AND id IN (SELECT json_extract(d.value,'$.id') FROM json_each(?) d
          JOIN memories k ON k.id=json_extract(d.value,'$.keep') AND k.status='active')`)
      .bind(ts, artifactId, JSON.stringify(drops)),
    db
      .prepare(`UPDATE artifacts SET data=json_set(data,'$.merged',changes()) WHERE id=?`)
      .bind(artifactId),
    db
      .prepare(`INSERT INTO memory_reviews(id,kind,scope,title,why,memory_ids,status,created_at)
      SELECT r.value->>'id', r.value->>'kind', r.value->>'scope', r.value->>'title', r.value->>'why', r.value->'ids','open',?
      FROM json_each(?) r
      WHERE EXISTS(SELECT 1 FROM artifacts WHERE id=?)
        AND NOT EXISTS (SELECT 1 FROM json_each(r.value,'$.ids') target
          LEFT JOIN memories m ON m.id=target.value AND m.status='active' WHERE m.id IS NULL)
        AND NOT EXISTS (SELECT 1 FROM memory_reviews prior
          WHERE prior.kind=r.value->>'kind' AND prior.memory_ids=r.value->'ids')
        AND NOT EXISTS (SELECT 1 FROM memory_reviews pending, json_each(pending.memory_ids) p
          WHERE pending.status IN ('open','answered') AND p.value IN (SELECT value FROM json_each(r.value,'$.ids')))`)
      .bind(ts, JSON.stringify(reviews), artifactId),
    db
      .prepare(`UPDATE artifacts SET data=json_set(data,'$.review_count',changes()) WHERE id=?`)
      .bind(artifactId),
    // 一覧は従来の記録を含めて索引から 1 行で読めるよう、確定した件数だけを同じ batch に記録する。
    db
      .prepare(`INSERT INTO artifacts(id,kind,ref,state,data,created_at,updated_at)
      SELECT ?, 'organizer_run', 'organizer:' || id, 'done',
             json_object('trigger','now','source',ref,
                         'merged',json_extract(data,'$.merged'),
                         'review_count',json_extract(data,'$.review_count')),
             created_at,updated_at
      FROM artifacts WHERE id=?`)
      .bind(generateId("artifact"), artifactId),
  ]);
  if (!claim?.meta.changes) return { ref, proposals: 0, merged: 0, already: true };
  return { ref, proposals: proposals.length, merged: merged?.meta.changes ?? 0, already: false };
}

export async function runDreamingOnDemand(env: Env, at = new Date()): Promise<DreamingResult> {
  const date = jstDate(at);
  return runDreaming(env, date, `dreaming:${date}T${jstTime(at)}`);
}

export async function latestDreaming(
  env: Env,
): Promise<{ ref: string; created_at: string } | null> {
  return (
    (await env.DB.prepare(
      "SELECT ref, created_at FROM artifacts WHERE kind = 'dreaming_proposal' ORDER BY created_at DESC LIMIT 1",
    ).first<{ ref: string; created_at: string }>()) ?? null
  );
}
