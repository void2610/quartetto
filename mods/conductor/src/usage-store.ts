import { type MeteredKind, agentPoolId } from "@quartetto/core/pure/agent-catalog";
import {
  CLAUDE_USAGE_POOL_ID,
  type PoolUsage,
  USAGE_REPORT_EVERY_MS,
  type UsageFailure,
  type UsageWindow,
  usageLevelOf,
  usageLimitUntilOf,
} from "@quartetto/core/pure/usage";
import type { AgentSummary } from "./adapters/usage-common.js";
import type { UsageSource } from "./adapters/usage.js";
import type { Caps } from "./caps.js";
import { hubGet, hubPut } from "./hub-client.js";
import { state } from "./state.js";

export function setClaudeAgentIds(items: readonly AgentSummary[]): void {
  state.claudeAgentIds = items
    .filter((e) => agentPoolId(e) === CLAUDE_USAGE_POOL_ID)
    .map((e) => e.id);
}

function windowsMoved(a: readonly UsageWindow[], b: readonly UsageWindow[]): boolean {
  if (a.length !== b.length) return true;
  return a.some((w, i) => {
    const o = b[i];
    return (
      !o ||
      o.kind !== w.kind ||
      o.resets_at !== w.resets_at ||
      o.remaining !== w.remaining ||
      Math.floor(o.percent_used) !== Math.floor(w.percent_used)
    );
  });
}
/** pool ごとの測った記録 (state.poolUsage の値) */
export interface PoolUsageEntry {
  kind?: MeteredKind;
  measuring?: boolean;
  failedAt?: string | null;
  failure?: UsageFailure | null;
  usage: PoolUsage | null;
  loaded: boolean;
  loading?: Promise<boolean> | undefined;
  poolKnown: boolean;
  measuredAt: number | null;
  reportedAt: number | null;
  usagePausedUntil?: string | null;
  /** 上限の手前で、人間の言いつけにより契約枠を止めずにいるか */
  waived?: boolean;
}

export function poolUsageEntry(poolId: string): PoolUsageEntry {
  let entry = state.poolUsage[poolId];
  if (!entry) {
    entry = { usage: null, loaded: false, poolKnown: false, measuredAt: null, reportedAt: null };
    state.poolUsage[poolId] = entry;
  }
  return entry;
}

/** いま分かっている pool の使用量 (G-15 などが読む) */
export function currentUsage(poolId: string): PoolUsage | null {
  return state.poolUsage[poolId]?.usage ?? null;
}

type SavedPool = {
  id: string;
  usage?: PoolUsage | null;
  usage_paused_until?: string | null;
  usage_failed_at?: string | null;
  usage_failure?: UsageFailure | null;
};

export async function loadUsage(caps: Caps, hubUrl: string, poolId: string) {
  const entry = poolUsageEntry(poolId);
  if (entry.loaded) return true;
  // 起動と最初の起動判定が重なっても、遅れて届いた古い値で測定結果を上書きしない。
  if (!entry.loading) {
    entry.loading = hubGet(caps.fetch, hubUrl, "/v1/pools")
      .then((raw) => {
        const pools = (raw as { items?: SavedPool[] } | null)?.items;
        if (!Array.isArray(pools)) return false;
        const pool = pools.find((p) => p.id === poolId);
        entry.poolKnown = !!pool;
        entry.usage = pool?.usage ?? null;
        entry.usagePausedUntil = pool?.usage_paused_until ?? null;
        const reportedAt = Date.parse(entry.usage?.measured_at ?? "");
        entry.reportedAt = Number.isFinite(reportedAt) ? reportedAt : null;
        entry.failedAt = pool?.usage_failed_at ?? null;
        entry.failure = pool?.usage_failure ?? null;
        entry.loaded = entry.poolKnown;
        return true;
      })
      .catch(() => false)
      .finally(() => {
        entry.loading = undefined;
      });
  }
  return entry.loading;
}

export function activeClaudeUsage(now: Date) {
  const usage = currentUsage(CLAUDE_USAGE_POOL_ID);
  if (!usage) return null;
  const windows = usage.windows.filter((w) => !w.resets_at || Date.parse(w.resets_at) > +now);
  return windows.length === usage.windows.length
    ? usage
    : { ...usage, windows, level: usageLevelOf(windows) };
}

export async function restoreClaudeUsage(caps: Caps, hubUrl: string, now = new Date()) {
  if (!(await loadUsage(caps, hubUrl, CLAUDE_USAGE_POOL_ID))) return;
  const entry = poolUsageEntry(CLAUDE_USAGE_POOL_ID);
  entry.kind = "claude";
  state.conductorUsageLimitUntil = usageLimitUntilOf(activeClaudeUsage(now)?.windows ?? []);
}

async function writeMeasurement(
  caps: Caps,
  hubUrl: string,
  source: UsageSource,
  measurement:
    | { usage: PoolUsage; usage_paused_until?: string | null }
    | { usage_failed_at: string; usage_failure: UsageFailure },
) {
  const entry = poolUsageEntry(source.poolId);
  const put = await hubPut(caps.fetch, hubUrl, `/v1/pools/${source.poolId}`, {
    ...(entry.poolKnown
      ? {}
      : { description: `${source.label} の契約枠`, capacity: null, paused_until: null }),
    ...measurement,
  }).catch(() => null);
  if (!put) return false;
  entry.loaded = true;
  entry.poolKnown = true;
  return true;
}

export async function reportFailure(
  caps: Caps,
  hubUrl: string,
  source: UsageSource,
  now: Date,
  reason: UsageFailure,
) {
  const entry = poolUsageEntry(source.poolId);
  if (entry.failedAt && entry.failure === reason) return;
  const failedAt = entry.failedAt ?? now.toISOString();
  if (
    await writeMeasurement(caps, hubUrl, source, {
      usage_failed_at: failedAt,
      usage_failure: reason,
    })
  ) {
    entry.failedAt = failedAt;
    entry.failure = reason;
  }
}

export async function saveUsage(
  caps: Caps,
  hubUrl: string,
  source: UsageSource,
  usage: PoolUsage,
  pausedUntil: string | null | undefined,
  now: Date,
) {
  const entry = poolUsageEntry(source.poolId);
  const prev = entry.usage;
  const pauseChanged = pausedUntil !== undefined && pausedUntil !== entry.usagePausedUntil;
  const changed =
    !!entry.failedAt ||
    !prev ||
    usage.level !== prev.level ||
    windowsMoved(prev.windows, usage.windows) ||
    pauseChanged ||
    !!usage.paused_by_usage !== !!prev.paused_by_usage ||
    entry.reportedAt === null ||
    +now < entry.reportedAt ||
    +now - entry.reportedAt >= USAGE_REPORT_EVERY_MS;
  if (changed) {
    const saved = await writeMeasurement(caps, hubUrl, source, {
      usage,
      ...(pauseChanged ? { usage_paused_until: pausedUntil } : {}),
    });
    // 失敗した水準を次回の比較元にすると、再送が省かれる。
    if (!saved) return null;
    if (pauseChanged) entry.usagePausedUntil = pausedUntil;
    entry.failedAt = null;
    entry.failure = null;
    entry.reportedAt = +now;
  }
  entry.usage = usage;
  entry.kind = source.kind;
  return changed;
}
