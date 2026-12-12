import { AGENT_CATALOG, type MeteredKind, agentPoolId } from "@quartetto/core/pure/agent-catalog";
import {
  CLAUDE_USAGE_POOL_ID,
  type PoolUsage,
  USAGE_REPORT_EVERY_MS,
  type UsageLevel,
  type UsageWindow,
  usageLevelOf,
} from "@quartetto/core/pure/usage";
import type { AgentSummary, UsageReader } from "./adapters/usage-common.js";
import { type UsageSource, usageSources } from "./adapters/usage.js";
import type { Caps } from "./caps.js";
import { updateConductorState } from "./console-sync.js";
import type { GuardContext, ToolCallLike } from "./guard-context.js";
import { isWorkerStart, usesSharedPool } from "./guard-delegation.js";
import { hubGet, hubPost, hubPut } from "./hub-client.js";
import { fetchUsageGrant } from "./merge-grant.js";
import { state } from "./state.js";
import {
  briefTag,
  needsPauseGrant,
  usageDecision,
  usageLimitMessage,
  windowsText,
  workerUsagePolicy,
} from "./usage-policy.js";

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
  failed?: boolean;
  usage: PoolUsage | null;
  loaded: boolean;
  poolKnown: boolean;
  measuredAt: number | null;
  reportedAt: number | null;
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

export interface PoolUsageTickResult {
  /** 水準が変わったときの、Conductor へ伝える文と起こす鍵 */
  wake: UsageWake | null;
  reported: boolean;
  /** 使用量の上限の知らせを Console の会話に出したら true */
  limitNotified?: boolean;
}

/**
 * 1つの source の使用量を測り、Hub の pool に書く。止める source は水準が止める側なら
 * pool を戻る時刻まで止め、抜けたら外す。前回の水準は Hub に残るので、
 * 起動し直しても同じ水準で二度起こさない
 */
export async function poolUsageTick(
  source: UsageSource,
  caps: Caps,
  hubUrl: string,
  now: Date,
  measure: UsageReader = source.measure,
  /** 人間が使用量を気にするなと言った言いつけの期限。上限の手前で止める前にだけ引く */
  waiver: () => Promise<number | null> = async () => null,
): Promise<PoolUsageTickResult> {
  const result: PoolUsageTickResult = { wake: null, reported: false };
  const entry = poolUsageEntry(source.poolId);
  if (entry.measuredAt !== null && now.getTime() - entry.measuredAt < source.measureEveryMs) {
    return result;
  }
  entry.measuredAt = now.getTime();
  const windows = await measure(caps, source.agent, hubUrl).catch(() => [] as UsageWindow[]);
  if (!entry.loaded) {
    const pools = (await hubGet(caps.fetch, hubUrl, "/v1/pools").catch(() => null)) as {
      items?: { id: string; usage?: PoolUsage | null; usage_failed_at?: string | null }[];
    } | null;
    if (!pools) return result;
    const pool = pools.items?.find((p) => p.id === source.poolId);
    entry.poolKnown = !!pool;
    entry.usage = pool?.usage ?? null;
    entry.failed = !!pool?.usage_failed_at;
    entry.loaded = entry.poolKnown || windows.length > 0;
  }
  if (windows.length === 0) {
    // 連続失敗の開始時刻だけを残し、直近の測定値と停止期限を保つ。
    if (entry.poolKnown && !entry.failed) {
      const put = await hubPut(caps.fetch, hubUrl, `/v1/pools/${source.poolId}`, {
        usage_failed_at: now.toISOString(),
      }).catch(() => null);
      entry.failed = !!put;
    }
    return result;
  }
  const prev = entry.usage;
  const prevLevel = prev?.level ?? "ok";
  const level = usageLevelOf(windows);
  const usage: PoolUsage = { windows, level, measured_at: now.toISOString() };
  const grant = needsPauseGrant(source.kind, level) ? await waiver().catch(() => null) : null;
  const decision = usageDecision(source.kind, prev, usage, entry.waived === true, grant, now);
  const body =
    decision.pausedUntil === undefined ? {} : { usage_paused_until: decision.pausedUntil };
  if (decision.pausedByUsage) usage.paused_by_usage = true;
  // Claude の窓が 100% なら、Conductor が返事できないことを Console の会話に1回だけ出す。
  // 前回の窓 (Hub に残る) と同じ戻る時刻なら出し直さない。出すのに失敗したら
  // pool も前のままにして、次の回でやり直す
  const limitUntil = decision.limit?.until;
  const prevLimitUntil = decision.limit?.previous;
  if (limitUntil && prevLimitUntil !== limitUntil && state.usageLimitNotifiedUntil !== limitUntil) {
    const posted = await hubPost(caps.fetch, hubUrl, "/v1/console/replies", {
      text: usageLimitMessage(limitUntil),
      finalized: true,
    }).catch(() => null);
    if (!posted) return result;
    state.usageLimitNotifiedUntil = limitUntil;
    result.limitNotified = true;
  }
  const changed =
    entry.failed ||
    !prev ||
    level !== prevLevel ||
    windowsMoved(prev.windows, windows) ||
    "usage_paused_until" in body ||
    now.getTime() - (entry.reportedAt ?? 0) >= USAGE_REPORT_EVERY_MS;
  if (changed) {
    const put = await hubPut(caps.fetch, hubUrl, `/v1/pools/${source.poolId}`, {
      ...body,
      // まだ無い pool を作るときは、容量と止める期限を明示する (Hub は補わない)
      ...(entry.poolKnown
        ? {}
        : {
            description: `${source.label} の契約枠`,
            capacity: null,
            paused_until: null,
          }),
      usage,
    }).catch(() => null);
    // Hub に書けなければ水準も前のままにし、次の回でやり直す
    if (!put) return result;
    entry.poolKnown = true;
    entry.failed = false;
    entry.reportedAt = now.getTime();
    result.reported = true;
  }
  entry.usage = usage;
  entry.kind = source.kind;
  // Conductor の様子に上限で止まっていることと戻る時刻を載せ、窓が戻ったら消す
  if (decision.limit) {
    if (limitUntil && state.conductorUsageLimitUntil !== limitUntil) {
      await updateConductorState(caps.fetch, hubUrl, {
        state: state.conductorWorking ? "working" : "idle",
        usageLimitUntil: limitUntil,
        now,
      }).catch(() => undefined);
    } else if (!limitUntil && (prevLimitUntil || state.conductorUsageLimitUntil)) {
      state.usageLimitNotifiedUntil = null;
      await updateConductorState(caps.fetch, hubUrl, {
        state: state.conductorWorking ? "working" : "idle",
        usageLimitUntil: null,
        now,
      }).catch(() => undefined);
    }
  }
  entry.waived = decision.waived ?? false;
  if (decision.reason) {
    const driving = windows.map((w) => w.resets_at ?? "").join(",");
    result.wake = {
      reason: decision.reason,
      key: `usage:${source.poolId}:${level}${decision.waived ? ":waived" : ""}:${driving}`,
      poolId: source.poolId,
      level,
      attention: decision.attention ?? false,
    };
  }
  return result;
}

export interface UsageWake {
  reason: string;
  key: string;
  poolId: string;
  level: UsageLevel;
  attention: boolean;
}

function setClaudeAgentIds(items: readonly AgentSummary[]): void {
  state.claudeAgentIds = items
    .filter((e) => agentPoolId(e) === CLAUDE_USAGE_POOL_ID)
    .map((e) => e.id);
}

/** G-15・G-17 が使う Claude の id を、まだ読んでいなければその場で読む (起動直後は使用量の見回りが一度も走っていない) */
export async function ensureClaudeAgentIds(caps: Caps, hubUrl: string): Promise<void> {
  if (state.claudeAgentIds.length > 0) return;
  const agents = (await hubGet(caps.fetch, hubUrl, "/v1/agents").catch(() => null)) as {
    items?: AgentSummary[];
  } | null;
  if (agents?.items) setClaudeAgentIds(agents.items);
}

export async function usageGuardContext(
  caps: Caps,
  hubUrl: string,
  call: ToolCallLike,
): Promise<GuardContext> {
  if (!isWorkerStart(call) || !call.input?.agent_id) return {};
  await ensureClaudeAgentIds(caps, hubUrl);
  const usage = currentUsage(CLAUDE_USAGE_POOL_ID);
  const now = new Date();
  const { restrictStart } = workerUsagePolicy(
    usesSharedPool(call, state),
    usage?.level ?? "ok",
    null,
    now.getTime(),
  );
  return {
    claudeAgentIds: state.claudeAgentIds,
    usageLevel: usage?.level,
    usageText: usage ? windowsText(usage.windows, now) : undefined,
    usageGrantedUntil: restrictStart ? await fetchUsageGrant(caps.fetch, hubUrl) : null,
  };
}

/** 全 source の使用量を測る。agent 一覧は1回だけ読み、G-15 用の Claude の id も更新する */
export async function usageTicks(
  caps: Caps,
  hubUrl: string,
  now: Date = new Date(),
  measures: Partial<Record<string, UsageSource["measure"]>> = {},
  onWake?: (wake: UsageWake) => Promise<void>,
): Promise<{ wakes: UsageWake[] }> {
  const agents = (await hubGet(caps.fetch, hubUrl, "/v1/agents").catch(() => null)) as {
    items?: AgentSummary[];
  } | null;
  const items = agents?.items ?? [];
  if (agents?.items) setClaudeAgentIds(items);
  const results = await Promise.all(
    usageSources(items).map(async (source) => {
      const entry = poolUsageEntry(source.poolId);
      // 起床ループと独立した計測で、応答の遅い枠だけが次の回を見送る。
      if (entry.measuring) return null;
      entry.measuring = true;
      try {
        const { wake } = await poolUsageTick(
          source,
          caps,
          hubUrl,
          now,
          measures[source.poolId],
          () => fetchUsageGrant(caps.fetch, hubUrl),
        );
        if (wake) await onWake?.(wake);
        return wake;
      } catch {
        return null;
      } finally {
        entry.measuring = false;
      }
    }),
  );
  return { wakes: results.filter((wake): wake is UsageWake => wake !== null) };
}

/** 通知のブリーフの使用量の行 (source の並び順) */
export function usageBriefLines(now: Date): string[] {
  const lines: string[] = [];
  for (const { kind, usage } of Object.values(state.poolUsage)) {
    if (!kind || !usage || usage.windows.length === 0) continue;
    lines.push(
      `- ${AGENT_CATALOG[kind].label} の使用量：${windowsText(usage.windows, now)}${briefTag(kind, usage.level)}`,
    );
  }
  return lines;
}
