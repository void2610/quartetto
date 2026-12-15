import { AGENT_CATALOG } from "@quartetto/core/pure/agent-catalog";
import type { GuardContext, ToolCallLike } from "@quartetto/core/pure/guard-context";
import { isWorkerStart, usesSharedPool } from "@quartetto/core/pure/guard-delegation";
import { CLAUDE_USAGE_POOL_ID } from "@quartetto/core/pure/usage";
import type { AgentSummary } from "./adapters/usage-common.js";
import type { Caps } from "./caps.js";
import { hubGet } from "./hub-client.js";
import { fetchUsageGrant } from "./merge-grant.js";
import { state } from "./state.js";
import { briefTag, windowsText, workerUsagePolicy } from "./usage-policy.js";
import { activeClaudeUsage, loadUsage, setClaudeAgentIds } from "./usage-store.js";

export {
  type PoolUsageTickResult,
  type UsageWake,
  poolUsageTick,
  usageTicks,
} from "./usage-scheduler.js";
export { type PoolUsageEntry, currentUsage, poolUsageEntry } from "./usage-store.js";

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
  const shared = usesSharedPool(call, state);
  if (shared) await loadUsage(caps, hubUrl, CLAUDE_USAGE_POOL_ID);
  const now = new Date();
  const usage = activeClaudeUsage(now);
  const { restrictStart } = workerUsagePolicy(shared, usage?.level ?? "ok", null, now.getTime());
  return {
    claudeAgentIds: state.claudeAgentIds,
    usageLevel: usage?.level,
    usageText: usage ? windowsText(usage.windows, now) : undefined,
    usageGrantedUntil: restrictStart ? await fetchUsageGrant(caps.fetch, hubUrl) : null,
  };
}

/** 通知のブリーフの使用量の行 (source の並び順) */
export function usageBriefLines(now: Date): string[] {
  const lines: string[] = [];
  for (const { kind, usage } of Object.values(state.poolUsage)) {
    if (!kind || !usage || usage.windows.length === 0) continue;
    lines.push(
      `- ${AGENT_CATALOG[kind].label} の使用量：${windowsText(usage.windows, now)}${briefTag(kind, usage, now)}`,
    );
  }
  return lines;
}
