// 記憶の画面の判定と文言 (Memory.dc.html, docs/design/memory-review.md)。描画は memory.tsx
import type {
  ConsoleMemoryItem,
  ConsoleMemoryReviewAnswer,
  ConsoleMemoryReviewItem,
  ConsoleOrganizerInfo,
  ConsoleProjectItem,
} from "@quartetto/core/pure/console";
import { formatJst, projectDisplayName, relativeText } from "./view.js";

export type MemoryTab = "review" | "all" | "replaced";

export interface OrganizerFact {
  label: string;
  value: string;
  /** 見直しのカードの scope と同じ形のチップ。「日次」か「その場」 */
  chip: string | null;
}

/** 相対の時刻。1分未満は「たった今」 */
export function organizerRelative(iso: string, now: Date): string {
  const diff = now.getTime() - Date.parse(iso);
  if (Number.isFinite(diff) && diff >= 0 && diff < 60_000) return "たった今";
  return relativeText(iso, now);
}

/** 「その回」の文言。0 の件数は出さず、両方 0 なら「直しなし」 */
export function organizerRunSummary(changed: number, reviews: number): string {
  const parts: string[] = [];
  if (changed > 0) parts.push(`直した ${changed} 件`);
  if (reviews > 0) parts.push(`見直し ${reviews} 件`);
  return parts.length > 0 ? parts.join("・") : "直しなし";
}

/**
 * 次の日次。日次は日本時間で日付が変わった最初の cron (10分ごと) で走るので、
 * 次の日本時間 0時台までの相対で出す (例: 「0時台・6時間後」)
 */
export function nextDailyText(now: Date): string {
  const jst = new Date(now.getTime() + 9 * 60 * 60_000);
  const nextMidnightJst = Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate() + 1);
  const diffMin = Math.max(1, Math.ceil((nextMidnightJst - jst.getTime()) / 60_000));
  const rel = diffMin >= 60 ? `${Math.round(diffMin / 60)}時間後` : `${diffMin}分後`;
  return `0時台・${rel}`;
}

/** 整理役のカードの項目 (手本の4項目)。記録が無ければ「次の日次」だけ */
export function organizerFacts(
  organizer: ConsoleOrganizerInfo | null | undefined,
  now: Date,
): OrganizerFact[] {
  const facts: OrganizerFact[] = [];
  if (organizer?.last_run_at) {
    facts.push({
      label: "前回の整理",
      value: organizerRelative(organizer.last_run_at, now),
      chip: organizer.trigger === "daily" ? "日次" : organizer.trigger === "now" ? "その場" : null,
    });
    facts.push({
      label: "その回",
      value: organizerRunSummary(organizer.changed, organizer.reviews),
      chip: null,
    });
    if (organizer.added_since > 0) {
      facts.push({ label: "その後に足した記憶", value: `${organizer.added_since} 件`, chip: null });
    }
  }
  facts.push({ label: "次の日次", value: nextDailyText(now), chip: null });
  return facts;
}

const KIND_LABELS: Record<string, string> = {
  lesson: "教訓",
  decision: "決定",
  fact: "事実",
  preference: "好み",
};
const KIND_ORDER = ["lesson", "decision", "fact", "preference"];

export function memoryKindLabel(kind: string): string {
  return KIND_LABELS[kind] ?? kind;
}

/** 人間が足せる種類と並び (Hub の memoryCreateSchema の kind) */
export const MEMORY_ADD_KINDS = ["decision", "fact", "lesson", "preference"] as const;

/** 整理役を待つ項目の種類。記憶を開いて送った指示は instruction */
export function waitingKindLabel(kind: string): string {
  return kind === "instruction"
    ? "記憶への指示"
    : (REVIEW_KIND_LABELS[kind as ConsoleMemoryReviewItem["kind"]] ?? kind);
}

export const REVIEW_KIND_LABELS: Record<ConsoleMemoryReviewItem["kind"], string> = {
  conflict: "食い違い",
  overlap: "重なり",
  empty: "中身が分からない",
  stale: "古くなった",
};

/** 記憶の scope を、場所の名前 (全体・プロジェクトの表示名) にする */
export function memoryScopeLabel(scope: string, projects: readonly ConsoleProjectItem[]): string {
  if (scope === "global") return "全体";
  const lower = scope.toLowerCase();
  const found = projects.find(
    (p) =>
      p.id === scope ||
      p.repo === scope ||
      p.name.toLowerCase() === lower ||
      p.repo?.split("/").pop()?.toLowerCase() === lower,
  );
  return found ? projectDisplayName(found) : scope;
}

/** 手本の日付の形 (12/3 16:54、日本時間) */
export function memoryDate(iso: string): string {
  return formatJst(iso);
}

export function memorySourceLabel(sourceKind: string): string {
  return sourceKind === "human" ? "あなたの発言" : "Conductor";
}

export interface ReviewOption {
  key: string;
  label: string;
  sub: string;
}

/** 種類ごとの選択肢。まとめる文が無いと Hub が直せないので、merge はそのときだけ出す */
export function reviewOptions(review: ConsoleMemoryReviewItem): ReviewOption[] {
  if (review.kind === "conflict") {
    return [
      { key: "newer", label: "新しい方に合わせる", sub: "整理役が古い方を置き換え済みにする" },
      { key: "older", label: "古い方に合わせる", sub: "整理役が新しい方を置き換え済みにする" },
      ...(review.proposal
        ? [
            {
              key: "merge",
              label: "1つにまとめ直す",
              sub: "整理役が2つとも、下の文の1件に置き換える",
            },
          ]
        : []),
      { key: "keep", label: "食い違っていない", sub: "両方そのまま残す" },
    ];
  }
  if (review.kind === "overlap") {
    return [
      {
        key: "merge",
        label: "この文で1つにまとめる",
        sub: "整理役が選んだ記憶を置き換え済みにする",
      },
      { key: "keep", label: "まとめない", sub: "そのまま残す" },
    ];
  }
  if (review.kind === "stale") {
    return [
      { key: "delete", label: "消す", sub: "整理役が消す。置き換え済みにも残らない" },
      { key: "keep", label: "残す", sub: "まだ当てはまる。そのまま残す" },
    ];
  }
  return [
    { key: "delete", label: "選んだものを消す", sub: "整理役が消す。置き換え済みにも残らない" },
    { key: "keep", label: "残す", sub: "そのまま残す" },
  ];
}

export function reviewQuestion(review: ConsoleMemoryReviewItem): string {
  const n = review.memory_ids.length;
  if (review.kind === "conflict") return "この2つの記憶は食い違っています。どちらに合わせますか";
  if (review.kind === "overlap")
    return `同じことを言っている記憶が${n}件あります。1つにまとめますか`;
  if (review.kind === "stale") return "この記憶はもう当てはまらないかもしれません。消しますか";
  return `元の話が分からない自動の記録が${n}件あります。消しますか`;
}

/** 問いの下の説明。stale の why は整理役の見立てで、カードの中の枠に出すので、ここは種類の決まり文句 */
export function reviewWhy(review: ConsoleMemoryReviewItem): string {
  return review.kind === "stale"
    ? "後の決まりや今の作りでは、もう当てはまらないと整理役は見ています。消すか残すかを選んでください。"
    : review.why;
}

/** 選んだ形から、Hub へ送る答えを作る。自由記述が空なら送れないので null */
export function buildReviewAnswer(
  review: ConsoleMemoryReviewItem,
  choice: string,
  instruction: string,
  checkedIds: readonly string[],
): ConsoleMemoryReviewAnswer | null {
  if (choice === "free") {
    const text = instruction.trim();
    return text ? { choice: "free", instruction: text } : null;
  }
  if (review.kind === "stale") return { choice };
  if (review.kind !== "conflict" && choice !== "keep") {
    const selected = review.memory_ids.filter((id) => checkedIds.includes(id));
    if (selected.length === 0) return null;
    return { choice, selected_ids: selected };
  }
  return { choice };
}

/** 見直しの束 (判断のカードと同じ数え方)。画面を開いた時点の見直しで束を作り、後から来たものは末尾に足し、すべて答えたら残りで作り直す */
export function nextReviewBundle(
  prev: readonly string[] | null,
  openIds: readonly string[],
  doneIds: readonly string[],
): string[] {
  const done = new Set(doneIds);
  if (prev === null || prev.length === 0 || prev.every((id) => done.has(id))) {
    return openIds.filter((id) => !done.has(id));
  }
  const added = openIds.filter((id) => !prev.includes(id) && !done.has(id));
  return added.length > 0 ? [...prev, ...added] : [...prev];
}

export type ReviewSegment = "done" | "current" | "todo";

/** 束の中の進み。位置は答えた数 + 1、区切りは答えたもの・いま見ているもの・まだ */
export function reviewProgress(
  bundle: readonly string[],
  doneIds: readonly string[],
  currentId: string,
): { pos: number; total: number; segments: ReviewSegment[] } {
  const done = new Set(doneIds);
  const answered = bundle.filter((id) => done.has(id)).length;
  return {
    pos: Math.min(answered + 1, Math.max(bundle.length, 1)),
    total: Math.max(bundle.length, 1),
    segments: bundle.map((id) => (done.has(id) ? "done" : id === currentId ? "current" : "todo")),
  };
}

/** 答えた (あるいは「あとで」の) 後に出す項目。並びの次、末尾なら先頭へ回る */
export function nextReviewId(
  reviews: readonly ConsoleMemoryReviewItem[],
  currentId: string,
): string | null {
  const i = reviews.findIndex((r) => r.id === currentId);
  if (reviews.length <= 1) return null;
  const next = reviews[(i + 1) % reviews.length];
  return next && next.id !== currentId ? next.id : null;
}

export interface MemoryFilter {
  query: string;
  /** 場所の名前。null はすべての場所 */
  place: string | null;
  /** kind の鍵。null はすべての種類 */
  kind: string | null;
}

export interface MemoryRow {
  memory: ConsoleMemoryItem;
  place: string;
  /** 置き換え済みなら、置き換えた先の記憶の日付 */
  replacedByDate: string | null;
}

export interface MemoryGroup {
  name: string;
  rows: MemoryRow[];
}

/** 置き換えた先: supersedes でこの記憶を指す記憶 */
export function replacedByOf(
  memory: ConsoleMemoryItem,
  all: readonly ConsoleMemoryItem[],
): ConsoleMemoryItem | null {
  return all.find((m) => m.supersedes === memory.id && m.id !== memory.id) ?? null;
}

/** 場所の並び: 全体を先頭に、あとはプロジェクトの並び、知らない scope は名前順 */
function placeOrder(places: readonly string[], projects: readonly ConsoleProjectItem[]): string[] {
  const projectNames = projects.map((p) => projectDisplayName(p));
  const rank = (name: string) => {
    if (name === "全体") return -1;
    const i = projectNames.indexOf(name);
    return i >= 0 ? i : projectNames.length;
  };
  return [...places].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, "ja"));
}

/** 絞り込みのボタンに出す場所と種類 (いまの一覧にあるものだけ) */
export function memoryFilterOptions(
  memories: readonly ConsoleMemoryItem[],
  projects: readonly ConsoleProjectItem[],
): { places: string[]; kinds: string[] } {
  const places = placeOrder(
    [...new Set(memories.map((m) => memoryScopeLabel(m.scope, projects)))],
    projects,
  );
  const present = new Set(memories.map((m) => m.kind));
  const kinds = [
    ...KIND_ORDER.filter((k) => present.has(k)),
    ...[...present].filter((k) => !KIND_ORDER.includes(k)),
  ];
  return { places, kinds };
}

/** すべて・置き換え済みのタブの一覧を、場所ごとの組にする (新しい順) */
export function groupMemories(
  memories: readonly ConsoleMemoryItem[],
  all: readonly ConsoleMemoryItem[],
  projects: readonly ConsoleProjectItem[],
  filter: MemoryFilter,
): MemoryGroup[] {
  const q = filter.query.trim().toLowerCase();
  const rows: MemoryRow[] = [];
  for (const memory of memories) {
    const place = memoryScopeLabel(memory.scope, projects);
    if (filter.place !== null && place !== filter.place) continue;
    if (filter.kind !== null && memory.kind !== filter.kind) continue;
    if (
      q &&
      !memory.content.toLowerCase().includes(q) &&
      !(memory.quote ?? "").toLowerCase().includes(q)
    ) {
      continue;
    }
    const by = memory.status === "superseded" ? replacedByOf(memory, all) : null;
    rows.push({ memory, place, replacedByDate: by ? memoryDate(by.created_at) : null });
  }
  rows.sort((a, b) => b.memory.created_at.localeCompare(a.memory.created_at));
  const byPlace = new Map<string, MemoryRow[]>();
  for (const row of rows) {
    const list = byPlace.get(row.place) ?? [];
    list.push(row);
    byPlace.set(row.place, list);
  }
  return placeOrder([...byPlace.keys()], projects).map((name) => ({
    name,
    rows: byPlace.get(name) ?? [],
  }));
}
