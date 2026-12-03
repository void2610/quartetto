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

/** Hub の Console の伝言の直近 50 件から、マージを通してよい時刻を求める */
export async function fetchMergeGrant(fetch: HubFetch, hubUrl: string): Promise<number | null> {
  const out = (await hubGet(fetch, hubUrl, "/v1/console/messages").catch(() => null)) as {
    items?: ConsoleMessageLike[];
  } | null;
  return mergeGrantedUntil(out?.items ?? []);
}
