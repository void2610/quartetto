import { agentDefinition } from "@quartetto/core/pure/agent-catalog";
import type {
  ConsoleAgentItem,
  ConsoleHostItem,
  ConsoleLeaseItem,
  ConsoleSnapshot,
} from "@quartetto/core/pure/console";

import { CLAUDE_USAGE_POOL_ID } from "@quartetto/core/pure/usage";

export { agentKindLabel as kindLabel } from "@quartetto/core/pure/agent-catalog";
export function displayedPoolId(agent: ConsoleAgentItem) {
  return agent.pool_id ?? agentDefinition(agent.kind)?.usage?.poolId;
}

export function poolStatusChip(pool: ConsoleSnapshot["pools"][number], now: Date) {
  const paused = pool.paused_until !== null && new Date(pool.paused_until) > now;
  if (paused)
    return (
      <span className="chip chip-amber">
        <span className="dot" />
        一時停止中
      </span>
    );
  if (pool.usage?.level === "stop")
    return (
      <span className="chip chip-red">
        <span className="dot" />
        {pool.usage.windows.some((w) => w.percent_used >= 100) ? "上限に到達" : "上限の手前"}
      </span>
    );
  if (pool.usage?.level === "save")
    return (
      <span className="chip chip-amber">
        <span className="dot" />
        {pool.id === CLAUDE_USAGE_POOL_ID ? "節約中" : "節約を推奨"}
      </span>
    );
  return (
    <span className="chip chip-green">
      <span className="dot" />
      利用できます
    </span>
  );
}

export function isConductorLeaseOf(snapshot: ConsoleSnapshot, lease: ConsoleLeaseItem): boolean {
  return (snapshot.agents ?? []).find((a) => a.id === lease.agent_id)?.kind === "conductor";
}

/** 作業中の数。Conductor の lease は台で何も起こさないので数えない (agents-hosts.md) */
export function workingLeaseCount(snapshot: ConsoleSnapshot): number {
  return snapshot.leases.filter((l) => l.status === "active" && !isConductorLeaseOf(snapshot, l))
    .length;
}

/** サイドバーの台のチップの色と文 (Resources.dc.html)。接続中は緑、切断は赤、それ以外は灰 */
export function hostStateOf(host: ConsoleHostItem): { label: string; color: string } {
  if (!host.enabled) return { label: "無効", color: "var(--faint)" };
  if (host.connected === true) return { label: "接続中", color: "var(--green)" };
  if (host.connected === false) return { label: "切断", color: "var(--red)" };
  return { label: "待機", color: "var(--faint)" };
}
