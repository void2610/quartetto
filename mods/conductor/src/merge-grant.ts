import { MERGE_GRANT_MS, USAGE_GRANT_MS, USAGE_WAIVER_MS } from "@quartetto/core/pure/guard-rules";
// G-08 の例外: 人間が Console で「マージしろ」と言った PR だけを、しばらく Conductor のマージに通す
import { isModText } from "@quartetto/core/pure/origin";
import type { HubFetch } from "./caps.js";
import { hubGet } from "./hub-client.js";

/** 人間がマージを言いつけてから、Conductor のマージを通す長さ */
export { MERGE_GRANT_MS };

const MERGE_INSTRUCTION = /マージ(しろ|して|しといて|お願い|頼む)/;
const MERGE_REFUSAL = /マージ(しない|するな|しては|しちゃ|しなくて|は待|を待)/;

export interface ConsoleMessageLike {
  /** Console の会話の項目。reply は Conductor の返事、無ければ人間の伝言 */
  kind?: "message" | "reply";
  action?: string;
  text?: string | null;
  created_at: string;
}

/** PR の指し先。repo (owner/name) が書かれず決められなければ null で、同じ番号ならどの repo も指す */
export interface PrRef {
  repo: string | null;
  number: number;
}

export interface MergeGrant {
  /** 通してよい PR と、それぞれを通す時刻 (ms) まで */
  prs: (PrRef & { until: number })[];
  /** PR を決められない言いつけが、聞き返しを示す時刻 (ms) まで。無ければ null */
  unresolvedUntil: number | null;
}

const PR_URL = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g;
const PR_QUALIFIED = /([\w.-]+\/[\w.-]+)#(\d+)/g;
const PR_BARE = /(?:^|[^\w/#])(?:#|PR\s*#?)(\d+)\b/gi;

/** 文に書かれた PR (URL・owner/name#番号・#番号・PR 番号) */
export function extractPrRefs(text: string): PrRef[] {
  const refs: PrRef[] = [];
  let rest = text;
  for (const re of [PR_URL, PR_QUALIFIED]) {
    for (const m of rest.matchAll(re)) refs.push({ repo: m[1] ?? null, number: Number(m[2]) });
    rest = rest.replace(re, " ");
  }
  for (const m of rest.matchAll(PR_BARE)) refs.push({ repo: null, number: Number(m[1]) });
  const seen = new Set<string>();
  return refs.filter((r) => {
    const key = `${r.repo?.toLowerCase() ?? ""}#${r.number}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const isHumanInstruction = (m: ConsoleMessageLike): boolean => {
  // カードの答えは選択肢の文をそのまま運ぶので、言いつけとして数えない
  if (m.kind === "reply" || (m.action !== "note" && m.action !== "go")) return false;
  const text = m.text ?? "";
  return !isModText(text) && MERGE_INSTRUCTION.test(text) && !MERGE_REFUSAL.test(text);
};

/** 言いつけに PR が無ければ、人間はその直前の Conductor の返事を見て言っているので、その返事の PR を指すとみなす */
export function mergeGrantOf(items: readonly ConsoleMessageLike[]): MergeGrant {
  const sorted = items
    .map((m) => ({ m, at: Date.parse(m.created_at) }))
    .filter((x) => Number.isFinite(x.at))
    .sort((a, b) => a.at - b.at);
  const grant: MergeGrant = { prs: [], unresolvedUntil: null };
  for (const [i, { m, at }] of sorted.entries()) {
    if (!isHumanInstruction(m)) continue;
    const until = at + MERGE_GRANT_MS;
    const replies = sorted
      .slice(0, i)
      .filter((x) => x.m.kind === "reply")
      .reverse();
    let refs = extractPrRefs(m.text ?? "");
    if (refs.length === 0) refs = extractPrRefs(replies[0]?.m.text ?? "");
    if (refs.length === 0) {
      grant.unresolvedUntil = Math.max(grant.unresolvedUntil ?? 0, until);
      continue;
    }
    for (const ref of refs) {
      const repo =
        ref.repo ??
        replies
          .flatMap((x) => extractPrRefs(x.m.text ?? ""))
          .find((r) => r.repo && r.number === ref.number)?.repo ??
        null;
      grant.prs.push({ repo, number: ref.number, until });
    }
  }
  return grant;
}

/** 通してよい PR の中で、指し先が当たる言いつけがいまも生きているか */
export function isMergeGranted(grant: MergeGrant, target: PrRef, now: number): boolean {
  return grant.prs.some(
    (g) =>
      now < g.until &&
      g.number === target.number &&
      (g.repo === null || g.repo.toLowerCase() === target.repo?.toLowerCase()),
  );
}

/** 人間が Claude の Worker を言いつけてから、G-15 を通す長さ */
export { USAGE_GRANT_MS };

/** 人間が使用量を気にするなと言ってから、G-15 を通す長さ */
export { USAGE_WAIVER_MS };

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

/** Hub の Console の会話 (人間の伝言と Conductor の返事) の直近から、マージを通してよい PR を求める */
export async function fetchMergeGrant(fetch: HubFetch, hubUrl: string): Promise<MergeGrant> {
  const out = (await hubGet(fetch, hubUrl, "/v1/console/conversation").catch(() => null)) as {
    items?: ConsoleMessageLike[];
  } | null;
  return mergeGrantOf(out?.items ?? []);
}
