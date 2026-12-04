// G-08 の例外: 人間が Console で「マージしろ」と言った後のしばらくだけ、Conductor のマージを通す
import type { HubFetch } from "./caps.js";
import { hubGet } from "./hub-client.js";

/** 人間がマージを言いつけてから、Conductor のマージを通す長さ */
export const MERGE_GRANT_MS = 60 * 60_000;

const MERGE_INSTRUCTION = /マージ(しろ|して|しといて|お願い|頼む)/;
const MERGE_REFUSAL = /マージ(しない|するな|しては|しちゃ|しなくて|は待|を待)/;

export interface ConsoleMessageLike {
  action?: string;
  text?: string | null;
  created_at: string;
}

/** 人間の発言 (note・go) のうち、いちばん新しいマージの言いつけから MERGE_GRANT_MS までの時刻。無ければ null */
export function mergeGrantedUntil(messages: readonly ConsoleMessageLike[]): number | null {
  let latest: number | null = null;
  for (const m of messages) {
    // カードの答えは選択肢の文をそのまま運ぶので、言いつけとして数えない
    if (m.action !== "note" && m.action !== "go") continue;
    const text = m.text ?? "";
    if (!MERGE_INSTRUCTION.test(text) || MERGE_REFUSAL.test(text)) continue;
    const at = Date.parse(m.created_at);
    if (Number.isFinite(at) && (latest === null || at > latest)) latest = at;
  }
  return latest === null ? null : latest + MERGE_GRANT_MS;
}

/** 人間が Claude の Worker を言いつけてから、G-15 を通す長さ */
export const USAGE_GRANT_MS = 60 * 60_000;

/** 人間が使用量を気にするなと言ってから、G-15 を通す長さ */
export const USAGE_WAIVER_MS = 12 * 60 * 60_000;

// 「一旦気にするな」は1件の Worker ではなく作業の続く間の言いつけなので、夜を越える長さにする
const USAGE_GRANTS: readonly { pattern: RegExp; ms: number }[] = [
  { pattern: /G-15 を通す|Claude で(進め|やれ|やって|動かせ)/, ms: USAGE_GRANT_MS },
  { pattern: /使用[量料][^。\n]*気にするな/, ms: USAGE_WAIVER_MS },
];

/** 人間の発言 (note・go・カードの答え) の言いつけのうち、いちばん遅くまで G-15 を通す時刻。無ければ null */
export function usageGrantedUntil(messages: readonly ConsoleMessageLike[]): number | null {
  let until: number | null = null;
  for (const m of messages) {
    if (m.action !== "note" && m.action !== "go" && m.action !== "answer") continue;
    const at = Date.parse(m.created_at);
    if (!Number.isFinite(at)) continue;
    for (const g of USAGE_GRANTS) {
      if (!g.pattern.test(m.text ?? "")) continue;
      if (until === null || at + g.ms > until) until = at + g.ms;
    }
  }
  return until;
}

/** Hub の Console の伝言の直近 50 件から、G-15 を通してよい時刻を求める */
export async function fetchUsageGrant(fetch: HubFetch, hubUrl: string): Promise<number | null> {
  const out = (await hubGet(fetch, hubUrl, "/v1/console/messages").catch(() => null)) as {
    items?: ConsoleMessageLike[];
  } | null;
  return usageGrantedUntil(out?.items ?? []);
}

/** Hub の Console の伝言の直近 50 件から、マージを通してよい時刻を求める */
export async function fetchMergeGrant(fetch: HubFetch, hubUrl: string): Promise<number | null> {
  const out = (await hubGet(fetch, hubUrl, "/v1/console/messages").catch(() => null)) as {
    items?: ConsoleMessageLike[];
  } | null;
  return mergeGrantedUntil(out?.items ?? []);
}
