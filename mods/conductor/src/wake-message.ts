import { type BriefItem, briefItems } from "./brief.js";
import type { Caps } from "./caps.js";
import type { WakeEvent } from "./state.js";
import { BRIEF_CACHE_MS, INFO_STALE_MS, wakeMarker } from "./wake-pending.js";

function sectionOf(
  e: WakeEvent,
): "human" | "worker" | "pr" | "restart" | "compact" | "other" | "info" {
  if (e.category === "info") return "info";
  if (e.kind === "human") return "human";
  if (e.kind === "worker") return "worker";
  if (e.kind === "pr") return "pr";
  if (e.kind === "restart") return "restart";
  if (e.kind === "compact") return "compact";
  return "other";
}

const SECTION_TITLES = {
  restart: "起動し直し",
  compact: "文脈の圧縮",
  human: "人間",
  worker: "Worker",
  pr: "PR",
  other: "要対応",
  info: "お知らせ",
} as const;

function eventLine(e: WakeEvent): string {
  const times = e.count > 1 ? `（${e.count}回）` : "";
  return `- ${e.text}${times}`;
}

/** 起こす文を作る (2.5 節の形)。見出しに数、節は 起動し直し・文脈の圧縮・人間・Worker・PR・要対応・お知らせ・いまの状態 の順 */
export function composeWakeText(
  seq: number,
  events: readonly WakeEvent[],
  briefSection: readonly string[],
  now: number,
  options: { limitLifted?: boolean; briefFull?: boolean } = {},
): string {
  const by = {
    restart: [] as WakeEvent[],
    compact: [] as WakeEvent[],
    human: [] as WakeEvent[],
    worker: [] as WakeEvent[],
    pr: [] as WakeEvent[],
    other: [] as WakeEvent[],
    info: [] as WakeEvent[],
  };
  for (const e of events) by[sectionOf(e)].push(e);
  const heads: string[] = [];
  if (by.restart.length > 0) heads.push("起動し直し");
  if (by.compact.length > 0) heads.push("文脈の圧縮");
  for (const s of ["human", "worker", "pr", "other"] as const) {
    if (by[s].length > 0) heads.push(`${SECTION_TITLES[s]} ${by[s].length}`);
  }
  if (heads.length === 0 && by.info.length > 0) heads.push(`お知らせ ${by.info.length}`);
  const title = `${wakeMarker(seq)}${heads.join("・")}${options.limitLifted ? "（上限の間にたまった分）" : ""}`;
  const lines = [title.trimEnd()];
  for (const s of ["restart", "compact", "human", "worker", "pr", "other"] as const) {
    if (by[s].length === 0) continue;
    lines.push(`■ ${SECTION_TITLES[s]}`);
    for (const e of by[s]) lines.push(eventLine(e));
  }
  if (by.info.length > 0) {
    const fresh = by.info.filter((e) => now - e.lastAt < INFO_STALE_MS);
    const stale = by.info.length - fresh.length;
    lines.push(`■ ${SECTION_TITLES.info}`);
    for (const e of fresh) lines.push(eventLine(e));
    if (stale > 0) lines.push(`- ほか ${stale} 件`);
  }
  if (briefSection.length > 0) {
    lines.push(options.briefFull ? "■ いまの状態" : "■ いまの状態（変わった分）");
    lines.push(...briefSection);
  }
  return lines.join("\n");
}

let briefCache: { at: number; items: BriefItem[] } | null = null;

/** テスト用: まとめの使い回しを捨てる */
export function resetBriefCache(): void {
  briefCache = null;
}

export async function currentBrief(
  caps: Caps,
  hubUrl: string,
  now: number,
  force = false,
): Promise<BriefItem[] | null> {
  const root = caps.sessionRoot?.() ?? null;
  if (!root || !hubUrl) return null;
  if (!force && briefCache && now - briefCache.at < BRIEF_CACHE_MS) return briefCache.items;
  const items = await briefItems(caps, hubUrl, root, new Date(now)).catch(() => null);
  if (items) briefCache = { at: now, items };
  return items;
}
