// GitHub の API の上限 (1時間5000回) を使い切ったとき、認証切れや「見つからない」と読み違えない。
// gh auth status は上限中でも「token is invalid」と出し、gh api は 403/429 を返す。
// docs/design/gh-rate-limit.md
import type { ProcessRun } from "../caps.js";

/** 上限の情報が取れないとき (副次の上限など) に、確かめを延ばす時間 */
export const RATE_LIMIT_FALLBACK_MS = 5 * 60_000;

/** gh api の失敗の文面が API の上限か。権限の 403 (rate limit の語が無い) は含めない */
export function isRateLimitDetail(detail: string): boolean {
  if (/HTTP 429/.test(detail)) return true;
  return /HTTP 403/.test(detail) && /rate limit|abuse detection/i.test(detail);
}

/** gh api rate_limit の JSON から、核の上限の (残り, 戻る時刻 ms) を取る */
export function parseRateLimit(json: unknown): { remaining: number; resetAt: number } | null {
  const core = (json as { resources?: { core?: { remaining?: unknown; reset?: unknown } } } | null)
    ?.resources?.core;
  if (!core || typeof core.remaining !== "number" || typeof core.reset !== "number") return null;
  return { remaining: core.remaining, resetAt: core.reset * 1000 };
}

/** 上限が戻る時刻 (ms)。rate_limit の呼び出しは上限に数えられない。読めなければ一定時間先 */
export async function readRateLimitResetAt(
  processRun: ProcessRun | undefined,
  now: number = Date.now(),
): Promise<number> {
  const fallback = now + RATE_LIMIT_FALLBACK_MS;
  if (!processRun) return fallback;
  try {
    const out = await processRun(["gh", "api", "rate_limit"]);
    if (out.exitCode !== 0) return fallback;
    const parsed = parseRateLimit(JSON.parse(out.stdout));
    if (parsed && parsed.remaining === 0 && parsed.resetAt > now) return parsed.resetAt;
    return fallback;
  } catch {
    return fallback;
  }
}

/** ssh 越しでも使えるシェル。認証が通れば GH_OK、上限なら GH_LIMIT <reset の秒>、それ以外は GH_NG */
export function ghStatusShell(pathSetup: string): string {
  return [
    `${pathSetup}; if gh auth status -h github.com >/dev/null 2>&1; then echo GH_OK; else`,
    `r=$(gh api rate_limit --jq '.resources.core | "\\(.remaining) \\(.reset)"' 2>/dev/null);`,
    'case "$r" in "0 "*) echo "GH_LIMIT ${r#0 }";; *) echo GH_NG;; esac; fi',
  ].join(" ");
}

export type GhShellState = { kind: "ok" } | { kind: "ng" } | { kind: "limit"; resetAt: number };

/** ghStatusShell の出力を読む。読めなければ null */
export function parseGhShellState(stdout: string): GhShellState | null {
  if (stdout.includes("GH_OK")) return { kind: "ok" };
  const m = stdout.match(/GH_LIMIT (\d+)/);
  if (m) return { kind: "limit", resetAt: Number(m[1]) * 1000 };
  if (stdout.includes("GH_NG")) return { kind: "ng" };
  return null;
}
