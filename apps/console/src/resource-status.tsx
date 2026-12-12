import type {
  ConsoleHostItem,
  ConsoleLeaseItem,
  ConsoleSnapshot,
} from "@quartetto/core/pure/console";

export function kindLabel(kind: string): string {
  if (kind === "claude-local") return "Claude（ローカル）";
  if (kind === "claude-cloud") return "Claude（クラウド）";
  if (kind === "claude-api") return "Claude（API）";
  if (kind === "muse") return "Web";
  return kind;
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
        上限の手前
      </span>
    );
  if (pool.usage?.level === "save")
    return (
      <span className="chip chip-amber">
        <span className="dot" />
        節約中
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
  if (!host.enabled) return { label: "使わない", color: "var(--faint)" };
  if (host.connected === true) return { label: "接続中", color: "var(--green)" };
  if (host.connected === false) return { label: "切断", color: "var(--red)" };
  return { label: "待機", color: "var(--faint)" };
}
