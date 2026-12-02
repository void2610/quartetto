// dreaming の整理の提案 (conductor-memory 2節/3.3/3.5)。Hub と mod が共有する純関数。
// 入力は Hub の記録だけ。重複の統合だけが自動反映可 (auto) で、矛盾と CLAUDE.md への昇格は承認制。

export interface DreamingMemory {
  id: string;
  scope: string;
  kind: string;
  content: string;
  source_kind?: string | null;
  created_at?: string;
  updated_at?: string;
  last_used_at?: string | null;
}

export type DreamingProposal =
  | {
      type: "merge_duplicate";
      auto: true;
      keepId: string;
      dropId: string;
      scope: string;
      kind: string;
      content: string;
    }
  | { type: "conflict"; auto: false; ids: string[]; scope: string; kind: string; detail: string }
  | { type: "promotion_candidate"; auto: false; memoryId: string; content: string }
  | { type: "stale"; auto: false; memoryId: string; content: string };

export function normalizeContent(content: string): string {
  return content.replace(/\s+/g, "").replace(/[。、．,.]/g, "");
}

/** topic key: scope+kind が同じで先頭の主題 (最初の読点/空白まで、最大20字) が同じものを矛盾候補にする */
function topicKey(content: string): string {
  const head = content.split(/[はがをにへで、,\s]/)[0] ?? "";
  return head.slice(0, 20);
}

export function buildDreamingProposals(
  memories: DreamingMemory[],
  opts: { now?: Date; staleDays?: number } = {},
): DreamingProposal[] {
  const proposals: DreamingProposal[] = [];
  const active = memories;
  // 重複: 正規化した本文が一致する組は、新しいほうを残し古いほうを superseded にする提案 (自動)
  const byNorm = new Map<string, DreamingMemory[]>();
  for (const m of active) {
    const key = `${m.scope}\0${m.kind}\0${normalizeContent(m.content)}`;
    byNorm.set(key, [...(byNorm.get(key) ?? []), m]);
  }
  const dropped = new Set<string>();
  for (const group of byNorm.values()) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) =>
      (b.updated_at ?? "").localeCompare(a.updated_at ?? ""),
    );
    const keep = sorted[0] as DreamingMemory;
    for (const drop of sorted.slice(1)) {
      dropped.add(drop.id);
      proposals.push({
        type: "merge_duplicate",
        auto: true,
        keepId: keep.id,
        dropId: drop.id,
        scope: drop.scope,
        kind: drop.kind,
        content: drop.content,
      });
    }
  }
  // 矛盾候補: 同じ scope+kind+主題で本文が違う組は、どちらも残して CONFLICT として併記する (承認制)
  const byTopic = new Map<string, DreamingMemory[]>();
  for (const m of active) {
    if (dropped.has(m.id)) continue;
    const key = `${m.scope}\0${m.kind}\0${topicKey(m.content)}`;
    if (!topicKey(m.content)) continue;
    byTopic.set(key, [...(byTopic.get(key) ?? []), m]);
  }
  for (const group of byTopic.values()) {
    const distinct = new Set(group.map((m) => normalizeContent(m.content)));
    if (group.length >= 2 && distinct.size >= 2) {
      proposals.push({
        type: "conflict",
        auto: false,
        ids: group.map((m) => m.id),
        scope: (group[0] as DreamingMemory).scope,
        kind: (group[0] as DreamingMemory).kind,
        detail: group
          .map((m) => `${m.id} (${m.updated_at?.slice(0, 10) ?? "?"}): ${m.content}`)
          .join(" / "),
      });
    }
  }
  // 昇格候補: lesson は CLAUDE.md 昇格の候補として承認制で出す
  for (const m of active) {
    if (m.kind === "lesson")
      proposals.push({
        type: "promotion_candidate",
        auto: false,
        memoryId: m.id,
        content: m.content,
      });
  }
  // 棚卸し: 長く引かれていないもの
  const now = opts.now ?? new Date();
  const staleMs = (opts.staleDays ?? 30) * 24 * 60 * 60 * 1000;
  for (const m of active) {
    const last = m.last_used_at ?? m.updated_at;
    if (last && now.getTime() - Date.parse(last) > staleMs) {
      proposals.push({ type: "stale", auto: false, memoryId: m.id, content: m.content });
    }
  }
  return proposals;
}
