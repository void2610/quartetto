// DB 共通の小さなヘルパー。時刻は ISO 8601 UTC (H-04)、JSON 列は TEXT に文字列化する。
export function now(): string {
  return new Date().toISOString();
}

export function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export function stringifyJson(value: unknown): string {
  return JSON.stringify(value ?? {});
}

export async function addEvent(
  db: D1Database,
  ref: { taskId?: string | null; leaseId?: string | null },
  type: string,
  payload: Record<string, unknown>,
): Promise<number> {
  const row = await db
    .prepare(
      "INSERT INTO events (task_id, lease_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?) RETURNING seq",
    )
    .bind(ref.taskId ?? null, ref.leaseId ?? null, type, JSON.stringify(payload), now())
    .first<{ seq: number }>();
  return row?.seq ?? 0;
}

/** 一覧の ?limit= (既定50、最大500) と ?cursor= (オフセット) を読む (6.8) */
export function pageParams(url: URL): { limit: number; offset: number } {
  const limitRaw = Number(url.searchParams.get("limit") ?? "50");
  const limit = Number.isFinite(limitRaw) ? Math.min(500, Math.max(1, Math.floor(limitRaw))) : 50;
  const cursorRaw = Number(url.searchParams.get("cursor") ?? "0");
  const offset = Number.isFinite(cursorRaw) ? Math.max(0, Math.floor(cursorRaw)) : 0;
  return { limit, offset };
}

export function pageResult<T>(
  rows: T[],
  limit: number,
  offset: number,
): { items: T[]; next_cursor: string | null } {
  return {
    items: rows,
    next_cursor: rows.length === limit ? String(offset + limit) : null,
  };
}

// NOT IN は索引に乗らないので tasks_status の範囲の OR で書く。ORDER BY は +updated_at にして tasks_updated の全走査を選ばせない
export const UNFINISHED_TASK_STATUS =
  "(status < 'cancelled' OR (status > 'cancelled' AND status < 'done') OR status > 'done')";
