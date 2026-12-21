import { AGENT_CATALOG } from "@quartetto/core/pure/agent-catalog";
import type { PoolUsage, UsageFailure } from "@quartetto/core/pure/usage";
import type { Env } from "./env.js";

const { poolId: MUSE_POOL_ID, measureEveryMs } = AGENT_CATALOG.muse.usage;
// 成功しても値が変わらなければ書かないため、報告の間隔の3倍を超えたら古いとみなす
const STALE_MS = measureEveryMs * 3;
const APP_DOWN: readonly UsageFailure[] = [
  "timeout",
  "unavailable",
  "command_failed",
  "invalid_response",
];

interface Row {
  usage: string | null;
  usage_failed_at: string | null;
  usage_failure: UsageFailure | null;
  paused_until: string | null;
}

/** 定期の使用量の取得は毎回 Muse の画面を開くため、その結果をサインインと応答の観測として使う */
export function museStatusOf(row: Row | null, nowMs: number) {
  const usage = row?.usage ? (JSON.parse(row.usage) as PoolUsage) : null;
  const measured = usage ? Date.parse(usage.measured_at) : Number.NaN;
  const failedAt = row?.usage_failed_at ? Date.parse(row.usage_failed_at) : Number.NaN;
  const failing = row?.usage_failure != null && !(measured > failedAt) && Number.isFinite(failedAt);
  const fresh = !failing && nowMs - measured <= STALE_MS;
  const failure = failing ? (row?.usage_failure ?? null) : null;
  return {
    sign_in: failure === "unauthenticated" ? "signed_out" : fresh ? "signed_in" : "unknown",
    app:
      failure === "unauthenticated" || fresh
        ? "responding"
        : failure && APP_DOWN.includes(failure)
          ? "not_responding"
          : "unknown",
    usage: usage
      ? { windows: usage.windows, level: usage.level, measured_at: usage.measured_at }
      : null,
    paused_until: row?.paused_until ?? null,
    last_failure: failing ? { reason: failure, since: new Date(failedAt).toISOString() } : null,
  };
}

export async function museStatus(env: Env, nowMs = Date.now()) {
  const row = await env.DB.prepare(
    "SELECT usage,usage_failed_at,usage_failure,paused_until FROM pool_state WHERE id=?",
  )
    .bind(MUSE_POOL_ID)
    .first<Row>();
  return museStatusOf(row, nowMs);
}
