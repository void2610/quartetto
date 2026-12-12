import type { AgendaStaleRef } from "@quartetto/core/pure/summary";

export type { AgendaStaleRef };

const REF_ID = /\b(?:lse|tsk)_[0-9a-f]{16}\b/g;

/** 開いた agenda の項ごとに、指している閉じた lease・済んだタスクを返す (id の無い項は空) */
export async function staleRefsForAgenda(
  db: D1Database,
  items: readonly { id: string; content: string; ref: string | null }[],
): Promise<Map<string, AgendaStaleRef[]>> {
  const idsByItem = new Map<string, string[]>();
  const leaseIds = new Set<string>();
  const taskIds = new Set<string>();
  for (const item of items) {
    const ids = [...new Set(`${item.content} ${item.ref ?? ""}`.match(REF_ID) ?? [])];
    idsByItem.set(item.id, ids);
    for (const id of ids) (id.startsWith("lse_") ? leaseIds : taskIds).add(id);
  }
  // 種類ごとに IN の1回の問い合わせで主キーの索引から引く (json_each で値の数の上限を避ける)
  const [leases, tasks] = await Promise.all([
    leaseIds.size
      ? db
          .prepare(
            "SELECT id, status AS state FROM leases WHERE id IN (SELECT value FROM json_each(?)) AND status = 'released'",
          )
          .bind(JSON.stringify([...leaseIds]))
          .all<AgendaStaleRef>()
      : Promise.resolve({ results: [] as AgendaStaleRef[] }),
    taskIds.size
      ? db
          .prepare(
            "SELECT id, status AS state FROM tasks WHERE id IN (SELECT value FROM json_each(?)) AND status IN ('done', 'cancelled')",
          )
          .bind(JSON.stringify([...taskIds]))
          .all<AgendaStaleRef>()
      : Promise.resolve({ results: [] as AgendaStaleRef[] }),
  ]);
  const staleById = new Map([...leases.results, ...tasks.results].map((r) => [r.id, r]));
  const out = new Map<string, AgendaStaleRef[]>();
  for (const item of items) {
    const stale = (idsByItem.get(item.id) ?? [])
      .map((id) => staleById.get(id))
      .filter((r): r is AgendaStaleRef => r !== undefined);
    if (stale.length) out.set(item.id, stale);
  }
  return out;
}
