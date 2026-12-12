import {
  AGENT_CATALOG,
  METERED_KINDS,
  type MeteredKind,
  agentPoolId,
} from "@quartetto/core/pure/agent-catalog";
import { readAgyUsage } from "./antigravity-usage.js";
import { readClaudeUsage } from "./claude-usage.js";
import { readCodexUsage } from "./codex-usage.js";
import { readMuseUsage } from "./muse-usage.js";
import type { AgentSummary, UsageReader } from "./usage-common.js";

const readers: Record<MeteredKind, UsageReader> = {
  claude: readClaudeUsage,
  codex: readCodexUsage,
  muse: readMuseUsage,
  antigravity: readAgyUsage,
};

export function usageSources(agents: readonly AgentSummary[]) {
  return METERED_KINDS.flatMap((kind) => {
    const { usage, label } = AGENT_CATALOG[kind];
    // Conductor 自身も Claude の契約を使うので、Worker が無いときも測る。
    const agent =
      kind === "claude"
        ? { id: "conductor", pool_id: usage.poolId }
        : agents.find((a) => a.kind === kind && a.enabled !== false);
    if (!agent) return [];
    return [
      {
        kind,
        agent,
        label,
        poolId: agentPoolId(agent) ?? usage.poolId,
        measureEveryMs: usage.measureEveryMs,
        measure: readers[kind],
      },
    ];
  });
}
export type UsageSource = ReturnType<typeof usageSources>[number];
