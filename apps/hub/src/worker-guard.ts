import { sharedStartRefusal } from "@quartetto/core/pure/guard-delegation";
import { GUARD_EVENT } from "@quartetto/core/pure/guard-rules";
import { type ConsoleMessageLike, usageGrantedUntil } from "@quartetto/core/pure/merge-grant";
import { CLAUDE_USAGE_POOL_ID, type PoolUsage, activeUsage } from "@quartetto/core/pure/usage";
import {
  type PoolAssignment,
  sharesConductorPool,
  workerBriefRefusal,
} from "@quartetto/core/pure/worker-guard";
import { addEvent, parseJson } from "./db/helpers.js";
import { ApiError } from "./errors.js";
import { agentPoolSql } from "./pool-sql.js";

export async function usageGrant(db: D1Database) {
  const { results } = await db
    .prepare(
      "SELECT action,text,created_at FROM console_messages WHERE source IN ('console','chat') ORDER BY created_at DESC,id DESC LIMIT 50",
    )
    .all<ConsoleMessageLike>();
  return usageGrantedUntil(results);
}

export function checkBrief(acceptance: readonly string[]) {
  const message = workerBriefRefusal(acceptance);
  if (message) throw new ApiError("validation_failed", message);
}

// CLI の依頼には種類だけが入る。担当が複数あれば、どの割り当てでも共有枠を使うときにだけ先に判定する。
export async function requiresSharedPool(db: D1Database, kind: string, provider?: string) {
  const { results } = await db
    .prepare(`SELECT a.kind,${agentPoolSql("a")} AS agent_pool_id,pr.pool_id
    FROM agents a LEFT JOIN providers pr ON pr.id=? WHERE a.kind=? AND a.enabled=1`)
    .bind(provider ?? null, kind)
    .all<PoolAssignment>();
  return results.length ? results.every(sharesConductorPool) : sharesConductorPool({ kind });
}

export async function reservedSharedPool(db: D1Database, lease: string) {
  const row = await db
    .prepare(`SELECT ${agentPoolSql("a")} AS agent_pool_id,p.pool_id
    FROM leases l JOIN agents a ON a.id=l.agent_id LEFT JOIN providers p ON p.id=l.provider_id WHERE l.id=?`)
    .bind(lease)
    .first<{ agent_pool_id: string | null; pool_id: string | null }>();
  if (!row) throw new ApiError("stale_base", "予約された担当を確認できません");
  return sharesConductorPool(row);
}

export async function startRefusal(db: D1Database, shared: boolean, reason?: string) {
  if (!shared) return null;
  const raw = await db
    .prepare("SELECT usage FROM pool_state WHERE id=?")
    .bind(CLAUDE_USAGE_POOL_ID)
    .first<{ usage: string | null }>();
  const usage = activeUsage(parseJson<PoolUsage | null>(raw?.usage ?? null, null), Date.now());
  const usageLevel = usage?.level ?? "ok";
  return sharedStartRefusal(true, reason, {
    usageLevel,
    usageGrantedUntil: usageLevel === "ok" ? null : await usageGrant(db),
  });
}

export async function recordGuard(db: D1Database, rule: "G-15" | "G-17") {
  await addEvent(db, {}, GUARD_EVENT, { rule }).catch(() => undefined);
}

export async function assertStartAllowed(db: D1Database, shared: boolean, reason?: string) {
  const refusal = await startRefusal(db, shared, reason);
  if (!refusal) return;
  await recordGuard(db, refusal.rule);
  throw new ApiError(
    refusal.rule === "G-15" ? "requirements_unmet" : "validation_failed",
    refusal.message,
    { rule: refusal.rule },
  );
}
