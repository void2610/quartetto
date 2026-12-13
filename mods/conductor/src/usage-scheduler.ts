import { type PoolUsage, type UsageLevel, usageLevelOf } from "@quartetto/core/pure/usage";
import { type AgentSummary, type UsageReader, readUsage } from "./adapters/usage-common.js";
import { type UsageSource, usageSources } from "./adapters/usage.js";
import type { Caps } from "./caps.js";
import { hubGet } from "./hub-client.js";
import { fetchUsageGrant } from "./merge-grant.js";
import { deliverUsageNotice, publishUsageLimit } from "./usage-notification.js";
import { needsPauseGrant, usageDecision } from "./usage-policy.js";
import {
  loadUsage,
  poolUsageEntry,
  reportFailure,
  saveUsage,
  setClaudeAgentIds,
} from "./usage-store.js";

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
  const retryNotice = async () => {
    if (source.kind === "claude" && (await deliverUsageNotice(caps, hubUrl, now)))
      result.limitNotified = true;
    return result;
  };
  const entry = poolUsageEntry(source.poolId);
  if (entry.measuredAt !== null && now.getTime() - entry.measuredAt < source.measureEveryMs) {
    return retryNotice();
  }
  entry.measuredAt = now.getTime();
  const measurement = await readUsage(measure, caps, source.agent, hubUrl);
  if (!(await loadUsage(caps, hubUrl, source.poolId))) return result;
  if (!measurement.ok) {
    await reportFailure(caps, hubUrl, source.poolId, now, measurement.reason);
    return retryNotice();
  }
  const { windows } = measurement;
  const prev = entry.usage;
  const level = usageLevelOf(windows);
  const usage: PoolUsage = { windows, level, measured_at: now.toISOString() };
  const grant = needsPauseGrant(source.kind, level) ? await waiver().catch(() => null) : null;
  const decision = usageDecision(source.kind, prev, usage, entry.waived === true, grant, now);
  if (decision.pausedByUsage) usage.paused_by_usage = true;
  const reported = await saveUsage(caps, hubUrl, source, usage, decision.pausedUntil, now);
  if (reported === null) return result;
  result.reported = reported;
  if (decision.limit && (await publishUsageLimit(caps, hubUrl, now, decision.limit)))
    result.limitNotified = true;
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
