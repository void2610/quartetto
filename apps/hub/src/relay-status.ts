// 中継エージェントの接続の有無を D1 に置く (relay_agent_status)。
// 書くのは RelayHub の接続・切断・通信と台の報告で、読むのは
// /v1/relay/:host/status と Console。どちらも RelayHub (Durable Object) を呼ばない。
import { RELAY_IDLE_TIMEOUT_MS } from "./relay-core.js";

/** 接続・切断・通信のたびに、その台の1行を書き換える */
export async function writeRelayAgentStatus(
  db: D1Database,
  host: string,
  connected: boolean,
  nowMs: number = Date.now(),
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO relay_agent_status (host, connected, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(host) DO UPDATE SET connected = excluded.connected, updated_at = excluded.updated_at`,
    )
    .bind(host, connected ? 1 : 0, new Date(nowMs).toISOString())
    .run();
}

/**
 * つながっているか。主キーで1行だけ読む。
 * 切断の書き込みを取りこぼしても古いまま残らないよう、最後の時刻が
 * 無通信の期限 (RELAY_IDLE_TIMEOUT_MS) より古ければ切れているものとして返す
 */
export async function readRelayAgentConnected(
  db: D1Database,
  host: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const row = await db
    .prepare("SELECT connected, updated_at FROM relay_agent_status WHERE host = ?")
    .bind(host)
    .first<{ connected: number; updated_at: string }>();
  if (!row || row.connected !== 1) return false;
  const updatedAt = Date.parse(row.updated_at);
  return Number.isFinite(updatedAt) && nowMs - updatedAt < RELAY_IDLE_TIMEOUT_MS;
}
