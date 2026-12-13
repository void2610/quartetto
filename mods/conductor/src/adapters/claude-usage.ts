import type { UsageWindow } from "@quartetto/core/pure/usage";
import type { Caps } from "../caps.js";
import { createCurlHubFetch } from "../hub-client.js";
import { UsageReadError, isoOrNull, usageFailureReason } from "./usage-common.js";

/** Claude Code の /usage と同じ、アカウント全体の使用量 (Worker が使った分も入る) */
export const ACCOUNT_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const WINDOW_KINDS = ["five_hour", "seven_day"];

/** $.session.usage() の rateLimits の1件 */
export interface SessionRateLimit {
  kind: string;
  percentUsed: number;
  resetsAt?: string;
}

/** /api/oauth/usage の応答から 5時間と1週間の窓を取り出す */
export function parseAccountUsage(body: unknown): UsageWindow[] {
  const out: UsageWindow[] = [];
  if (typeof body !== "object" || body === null) return out;
  for (const kind of WINDOW_KINDS) {
    const w = (body as Record<string, unknown>)[kind] as
      | { utilization?: unknown; resets_at?: unknown }
      | null
      | undefined;
    if (!w || typeof w.utilization !== "number") continue;
    out.push({ kind, percent_used: w.utilization, resets_at: isoOrNull(w.resets_at) });
  }
  return out;
}

export function fromSessionRateLimits(raw: readonly SessionRateLimit[]): UsageWindow[] {
  return raw
    .filter((r) => WINDOW_KINDS.includes(r.kind))
    .map((r) => ({ kind: r.kind, percent_used: r.percentUsed, resets_at: isoOrNull(r.resetsAt) }));
}

const CREDENTIAL_READERS: readonly (readonly string[])[] = [
  ["security", "find-generic-password", "-s", "Claude Code-credentials", "-w"],
  // Linux の Claude Code はキーチェーンが無く、同じ JSON をこのファイルに置く
  ["sh", "-c", 'cat "$HOME/.claude/.credentials.json"'],
];

/** Claude Code が置く OAuth のトークン。値は呼び出し元へ返すだけで記録しない */
export async function readOauthToken(caps: Caps): Promise<string | null> {
  for (const argv of CREDENTIAL_READERS) {
    const r = await caps.processRun([...argv]).catch(() => null);
    if (!r || r.exitCode !== 0) continue;
    try {
      const token = (JSON.parse(r.stdout) as { claudeAiOauth?: { accessToken?: unknown } })
        .claudeAiOauth?.accessToken;
      if (typeof token === "string" && token) return token;
    } catch {
      // 次の置き場を見る
    }
  }
  return null;
}

/** アカウント全体の使用量。読めなければ、このセッションの最後の応答が伝えた窓で代える */
export async function readClaudeUsage(caps: Caps): Promise<UsageWindow[]> {
  const fetch = createCurlHubFetch(caps.processRun, () => readOauthToken(caps));
  let failure: unknown;
  const res = await fetch(ACCOUNT_USAGE_URL, {
    method: "GET",
    headers: { "anthropic-beta": "oauth-2025-04-20" },
  }).catch((err) => {
    failure = err;
    return null;
  });
  if (res?.ok) {
    try {
      const windows = parseAccountUsage(JSON.parse(res.text));
      if (windows.length > 0) return windows;
    } catch {
      // 代わりの値へ落とす
    }
  }
  const raw = caps.sessionRateLimits ? await caps.sessionRateLimits().catch(() => []) : [];
  const windows = fromSessionRateLimits(raw);
  if (windows.length) return windows;
  if (res?.status === 401 || res?.status === 403) throw new UsageReadError("unauthenticated");
  if (!res?.ok) throw new UsageReadError(usageFailureReason(failure));
  return [];
}
