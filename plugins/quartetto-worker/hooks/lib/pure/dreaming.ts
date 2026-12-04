// dreaming の整理の提案 (conductor-memory 2節/3.3/3.5)。Hub と mod が共有する純関数。
// 入力は Hub の記録だけ。重複の統合だけが自動反映可 (auto) で、矛盾と CLAUDE.md への昇格は
// Conductor が確かめる提案として出す (人間へ直接は出さない)。

export interface DreamingMemory {
  id: string;
  scope: string;
  kind: string;
  content: string;
  source?: string | null;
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
  | {
      type: "conflict";
      auto: false;
      ids: string[];
      scope: string;
      kind: string;
      /** 何が逆かを1行で書いた説明 (対象と逆の内容) */
      reason: string;
      /** 出典と日付つきの併記 */
      detail: string;
    }
  | { type: "promotion_candidate"; auto: false; memoryId: string; content: string }
  | { type: "stale"; auto: false; memoryId: string; content: string };

export function normalizeContent(content: string): string {
  return content.replace(/\s+/g, "").replace(/[。、．,.]/g, "");
}

/** 助詞と句読点を落とした比較用の芯 */
function coreText(content: string): string {
  return normalizeContent(content).replace(/[はがをにへでとやの]/g, "");
}

const ACTORS = ["Conductor", "Muse", "Worker", "人間", "ユーザー"] as const;

function findActor(content: string): string | null {
  for (const actor of ACTORS) {
    if (content.includes(actor)) return actor;
  }
  return null;
}

/** 担い手と述語の補助表現を落とし、行為だけの芯を返す (担い手の取り違え判定用) */
function actionCore(content: string, actor: string): string {
  let s = content.split(actor).join("");
  s = s.replace(/(行う|行なう|担当する|担当|する|やる|行い|します|です|である)/g, "");
  return coreText(s);
}

const NEGATION_MARKERS = [
  "しない",
  "しません",
  "変えない",
  "行わない",
  "行なわない",
  "ではない",
  "ではありません",
  "禁止",
  "ない",
] as const;

function isNegated(content: string): boolean {
  return NEGATION_MARKERS.some((marker) => content.includes(marker));
}

/** 否定表現を肯定の形へ寄せた芯 (肯定/否定の逆判定用) */
function affirmativeCore(content: string): string {
  let s = content;
  s = s.replace(/変えない/g, "変える");
  s = s.replace(/行わない|行なわない/g, "行う");
  s = s.replace(/しません/g, "する");
  s = s.replace(/しない/g, "する");
  s = s.replace(/ではありません/g, "である");
  s = s.replace(/ではない/g, "である");
  s = s.replace(/禁止する/g, "する");
  s = s.replace(/禁止/g, "");
  s = s.replace(/ない/g, "");
  return coreText(s);
}

const ANTONYM_PAIRS: [string, string][] = [
  ["自動", "手動"],
  ["許可", "禁止"],
  ["有効", "無効"],
  ["公開", "非公開"],
  ["残す", "削除"],
  ["残す", "消す"],
  ["増やす", "減らす"],
  ["開始", "停止"],
  ["開く", "閉じる"],
];

/**
 * 2件が「同じ対象について逆のことを言っている」かを判定し、逆なら何が逆かを1行で返す。
 * 語の重なりだけでは矛盾にしない。次のいずれかで、対象 (芯) が一致し、かつ逆の軸が
 * 食い違うときだけ矛盾とする。
 * - 同じ行為の担い手が別の主体になっている
 * - 同じ命題について肯定と否定になっている
 * - 同じ対象について反対語の組 (自動/手動など) が食い違っている
 * 条件や対象が違う組 (例: 尽きそうなときと上限の手前) は芯が一致しないため矛盾にならない。
 */
export function conflictReason(a: DreamingMemory, b: DreamingMemory): string | null {
  if (a.scope !== b.scope || a.kind !== b.kind) return null;
  if (normalizeContent(a.content) === normalizeContent(b.content)) return null;

  // 同じ行為の担い手が違う
  const actorA = findActor(a.content);
  const actorB = findActor(b.content);
  if (actorA && actorB && actorA !== actorB) {
    const coreA = actionCore(a.content, actorA);
    const coreB = actionCore(b.content, actorB);
    if (coreA.length >= 2 && coreA === coreB) {
      return `対象「${coreA}」の担い手が「${actorA}」と「${actorB}」で逆`;
    }
  }

  // 同じ命題の肯定と否定
  if (isNegated(a.content) !== isNegated(b.content)) {
    const coreA = affirmativeCore(a.content);
    const coreB = affirmativeCore(b.content);
    if (coreA.length >= 2 && coreA === coreB) {
      return `対象「${coreA}」について肯定と否定で逆`;
    }
  }

  // 同じ対象への反対語
  for (const [x, y] of ANTONYM_PAIRS) {
    const aHas = a.content.includes(x) ? x : a.content.includes(y) ? y : null;
    const bHas = b.content.includes(x) ? x : b.content.includes(y) ? y : null;
    if (!aHas || !bHas || aHas === bHas) continue;
    const coreA = coreText(a.content.split(aHas).join(""));
    const coreB = coreText(b.content.split(bHas).join(""));
    if (coreA.length >= 2 && coreA === coreB) {
      return `対象「${coreA}」について「${aHas}」と「${bHas}」で逆`;
    }
  }

  return null;
}

function sourceLabel(m: DreamingMemory): string {
  const date = m.updated_at?.slice(0, 10) ?? m.created_at?.slice(0, 10) ?? "?";
  const source = m.source ?? m.source_kind ?? "?";
  return `${m.id} (出典: ${source}, ${date})`;
}

export function buildDreamingProposals(
  memories: DreamingMemory[],
  opts: { now?: Date; staleDays?: number; since?: string | null } = {},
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
  // 矛盾: 同じ対象について逆のことを言っている組だけを、理由1行と出典・日付つきで出す。
  // 語の重なりや主題の一致だけでは出さない。
  const candidates = active.filter((m) => !dropped.has(m.id));
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      const a = candidates[i] as DreamingMemory;
      const b = candidates[j] as DreamingMemory;
      const reason = conflictReason(a, b);
      if (!reason) continue;
      proposals.push({
        type: "conflict",
        auto: false,
        ids: [a.id, b.id],
        scope: a.scope,
        kind: a.kind,
        reason,
        detail: `${reason} — ${sourceLabel(a)}: ${a.content} / ${sourceLabel(b)}: ${b.content}`,
      });
    }
  }
  // 昇格候補: lesson は CLAUDE.md 昇格の候補として Conductor の判断用に出す
  // 前回の提案より後に作られた・変わったものだけ (前回が無ければすべて)。決めた済みの lesson を毎日出さない
  const since = opts.since ? Date.parse(opts.since) : Number.NaN;
  for (const m of active) {
    const changed = Date.parse(m.updated_at ?? m.created_at ?? "");
    const isNew = Number.isNaN(since) || Number.isNaN(changed) || changed > since;
    if (m.kind === "lesson" && isNew)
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
