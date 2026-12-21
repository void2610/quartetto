import { AGENT_CATALOG, METERED_KINDS, agentPoolId } from "@quartetto/core/pure/agent-catalog";
import { usageReader } from "./registry.js";
import type { AgentSummary } from "./usage-common.js";

export function usageSources(agents: readonly AgentSummary[]) {
  return METERED_KINDS.flatMap((kind) => {
    const { usage, label } = AGENT_CATALOG[kind];
    const agent = agents.find((a) => a.kind === kind && a.enabled !== false);
    if (!agent) return [];
    return [
      {
        kind,
        agent,
        label,
        poolId: agentPoolId(agent) ?? usage.poolId,
        measureEveryMs: usage.measureEveryMs,
        measure: usageReader(kind),
      },
    ];
  });
}
export type UsageSource = ReturnType<typeof usageSources>[number];
