import { agentPoolId, usesApiProvider } from "@quartetto/core/pure/agent-catalog";
import type {
  ConsoleAgentItem,
  ConsoleHostItem,
  ConsoleLeaseItem,
  ConsoleProviderItem,
  ConsoleSnapshot,
} from "@quartetto/core/pure/console";

import {
  CLAUDE_USAGE_POOL_ID,
  USAGE_REPORT_EVERY_MS,
  type UsageFailure,
  usageAvailability,
} from "@quartetto/core/pure/usage";

export { agentKindLabel as kindLabel } from "@quartetto/core/pure/agent-catalog";
export { agentPoolId as displayedPoolId };

type Pool = ConsoleSnapshot["pools"][number];

// 一覧と詳細で枠の集まりが食い違わないよう、組み立てはここだけに置く
export function resourceCards(
  agents: ConsoleAgentItem[],
  providers: ConsoleProviderItem[],
  pools: Pool[],
) {
  // API の枠は提供先が持つため、同じ枠を使う提供先が複数あっても見出しと行は一度だけ出す
  const api = agents.find((a) => usesApiProvider(a.kind));
  const apiIds = new Set(api ? [api.pool_id, ...providers.map((p) => p.pool_id)] : []);
  const primary = pools.find((pool) => apiIds.has(pool.id))?.id;
  const groupId = (id: string) => (primary && apiIds.has(id) ? primary : id);
  const groups = new Map<string, { pools: Pool[]; members: ConsoleAgentItem[] }>();
  for (const pool of pools) {
    const id = groupId(pool.id);
    const group = groups.get(id) ?? { pools: [], members: [] };
    group.pools.push(pool);
    groups.set(id, group);
  }
  const remaining: ConsoleAgentItem[] = [];
  for (const agent of agents) {
    const id = agent === api ? primary : agentPoolId(agent);
    const members = (id ? groups.get(groupId(id))?.members : undefined) ?? remaining;
    members.push(agent);
  }
  if (remaining.length) groups.set("", { pools: [], members: remaining });
  const cards = [...groups.values()].map((group) => {
    // 共有契約では、順位を持たない Conductor が先頭にいても Worker の優先順位に合わせる。
    const first =
      group.members.find((a) => a.enabled && a.kind !== "conductor") ?? group.members[0];
    return { ...group, order: first ? agents.indexOf(first) : Number.POSITIVE_INFINITY };
  });
  cards.sort(
    (a, b) => a.order - b.order || (a.pools[0]?.id ?? "").localeCompare(b.pools[0]?.id ?? ""),
  );
  return cards;
}

// 詳細の枠は、一覧でそのエージェントが並ぶカードの枠をそのまま使う
export function agentPools(
  agents: ConsoleAgentItem[],
  providers: ConsoleProviderItem[],
  pools: Pool[],
  agentId: string,
): Pool[] {
  return (
    resourceCards(agents, providers, pools).find((card) =>
      card.members.some((member) => member.id === agentId),
    )?.pools ?? []
  );
}

const failureLabels = {
  timeout: "タイムアウト",
  unauthenticated: "ログインが必要です",
  command_failed: "コマンドの実行に失敗",
  configuration: "測定の設定に不備があります",
  invalid_response: "応答を読み取れません",
  unavailable: "原因不明",
} satisfies Record<UsageFailure, string>;

function activePauses(pool: Pool, now: Date) {
  const pauses: { label: string; until: string }[] = [];
  function add(label: string, until?: string | null) {
    if (until && Date.parse(until) > +now) pauses.push({ label, until });
  }
  add("手動停止", pool.manual_paused_until);
  add("使用量による自動停止", pool.usage_paused_until);
  if (!pauses.length) add("新しい作業を停止", pool.paused_until);
  return pauses;
}

export function poolStatus(pool: Pool, now: Date) {
  const pauses = activePauses(pool, now);
  const failure =
    pool.usage_failed_at && pool.usage_failure ? failureLabels[pool.usage_failure] : null;
  // 変化がなくても定期報告がある。通信断で失敗時刻も届かない場合は2回分待つ。
  const stale =
    pool.usage && +now - Date.parse(pool.usage.measured_at) >= 2 * USAGE_REPORT_EVERY_MS;
  const warning = pool.usage_failed_at ? "使用量の取得に失敗" : stale ? "使用量の更新なし" : null;
  const availability = pool.usage ? usageAvailability(pool.usage, +now) : "available";
  return { paused: pauses.length > 0, pauses, warning, failure, availability };
}

export function poolStatusChip(
  pool: Pool,
  { paused, warning, availability }: ReturnType<typeof poolStatus>,
) {
  if (paused || warning)
    return (
      <span className="chip chip-amber">
        <span className="dot" />
        {paused ? "一時停止中" : warning}
      </span>
    );
  if (availability === "extra")
    return (
      <span className="chip chip-amber">
        <span className="dot" />
        追加の枠を利用可能
      </span>
    );
  if (
    availability === "available" &&
    pool.usage?.windows.some((w) => w.kind === "extra_tokens" && w.percent_used >= 100)
  )
    return (
      <span className="chip chip-green">
        <span className="dot" />
        週間分を利用可能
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
