// POST の Idempotency-Key 対応 (H-06)。同じキーの再送には24時間以内なら最初の応答をそのまま返す。
import { now } from "./db/helpers.js";

const WINDOW_MS = 24 * 60 * 60 * 1000;

export async function findStoredResponse(
  db: D1Database,
  key: string,
): Promise<{ status: number; response: string } | null> {
  const row = await db
    .prepare("SELECT status, response, created_at FROM idempotency WHERE key = ?")
    .bind(key)
    .first<{ status: number; response: string; created_at: string }>();
  if (!row) return null;
  if (Date.now() - Date.parse(row.created_at) > WINDOW_MS) {
    await db.prepare("DELETE FROM idempotency WHERE key = ?").bind(key).run();
    return null;
  }
  return { status: row.status, response: row.response };
}

export async function storeResponse(
  db: D1Database,
  key: string,
  method: string,
  path: string,
  status: number,
  response: string,
): Promise<void> {
  await db
    .prepare(
      "INSERT OR REPLACE INTO idempotency (key, method, path, status, response, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(key, method, path, status, response, now())
    .run();
}
