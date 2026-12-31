import type { UsageWindow } from "@quartetto/core/pure/usage";
import type { Caps } from "../caps.js";
import { clearClaudeEnvironment } from "./claude-headless.js";
import { UsageReadError, checkUsageCommand } from "./usage-common.js";

const windows = [
  ["Current session", "five_hour"],
  ["Current week (all models)", "seven_day"],
] as const;

const loginRequired =
  /not logged in|login required|not authenticated|unauthenticated|please (?:log|sign) in|run \/login/i;

// 集計だけの応答は未ログインと取得失敗のどちらでもありうるため、明示的なログイン要求と区別する。
class SummaryOnlyUsageError extends UsageReadError {
  constructor() {
    super("unauthenticated");
  }
}

function resetTime(text: string, now: Date): string | null {
  const match =
    /\bresets ([A-Z][a-z]{2}) (\d{1,2}) at (\d{1,2})(?::(\d{2}))?(am|pm) \((?:UTC|GMT)\)/.exec(
      text,
    );
  if (!match) return null;
  const month = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec"
    .split(" ")
    .indexOf(match[1] ?? "");
  const day = Number(match[2]);
  const hour = Number(match[3]);
  const minute = Number(match[4] ?? 0);
  if (month < 0 || hour < 1 || hour > 12 || minute > 59) return null;
  // /usage は年を省く。年越しと計測中のリセットだけを許し、不明な時刻で長期間止めない。
  const year = now.getUTCFullYear();
  for (const y of [year, year + 1, year - 1]) {
    const reset = new Date(
      Date.UTC(y, month, day, (hour % 12) + (match[5] === "pm" ? 12 : 0), minute),
    );
    const delta = +reset - +now;
    if (reset.getUTCMonth() === month && delta >= -60_000 && delta <= 8 * 86400_000)
      return reset.toISOString();
  }
  return null;
}

export function parseClaudeUsage(stdout: string, now = new Date()): UsageWindow[] {
  let reply: Record<string, unknown>;
  try {
    reply = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (
    !reply ||
    reply.type !== "result" ||
    reply.local_command !== "usage" ||
    reply.num_turns !== 0 ||
    reply.is_error !== false ||
    typeof reply.result !== "string"
  )
    return [];
  if (loginRequired.test(reply.result)) throw new UsageReadError("unauthenticated");
  const lines = reply.result.split(/\r?\n/).map((s) => s.trim());
  // 未ログインでは契約の窓が付かず、セッション集計だけが成功として返る。
  if (
    !windows.some(([label]) => lines.some((line) => line.startsWith(`${label}:`))) &&
    lines.some((line) => /^(?:Estimated|Total) cost:/.test(line))
  )
    throw new SummaryOnlyUsageError();
  const out: UsageWindow[] = [];
  for (const [label, kind] of windows) {
    const matches = lines.filter((line) => line.startsWith(`${label}:`));
    if (matches.length === 0) continue;
    const detail = matches[0]?.slice(label.length + 1) ?? "";
    const percent = /^\s*(\d+(?:\.\d+)?)% used\b/.exec(detail);
    if (matches.length !== 1 || !percent || Number(percent[1]) > 100) return [];
    const resets_at = resetTime(detail, now);
    if (/\bresets\b/.test(detail) && !resets_at) return [];
    out.push({ kind, percent_used: Number(percent[1]), resets_at });
  }
  return out;
}

function runClaude(caps: Caps, args: string[]) {
  return caps.processRun(
    ["/bin/sh", "-c", `${clearClaudeEnvironment}; exec claude "$@"`, "qt-usage", ...args],
    { env: { TZ: "UTC", LC_ALL: "en_US.UTF-8" }, timeoutMs: 25_000, stdin: "" },
  );
}

export async function readClaudeUsage(caps: Caps): Promise<UsageWindow[]> {
  const result = await runClaude(caps, [
    "-p",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--tools",
    "",
    "--no-session-persistence",
    "--output-format",
    "json",
    "--system-prompt",
    "Respond to local commands only.",
    "/usage",
  ]);
  try {
    const measured = parseClaudeUsage(result.stdout);
    checkUsageCommand(result);
    return measured;
  } catch (error) {
    if (!(error instanceof SummaryOnlyUsageError)) throw error;
    if (loginRequired.test(result.stderr ?? "")) throw new UsageReadError("unauthenticated");
    // 集計だけの応答は取得失敗でもありうるため、同じ環境のログイン状態で区別する。
    const auth = await runClaude(caps, ["auth", "status", "--json"]).catch(() => null);
    let loggedIn: unknown;
    try {
      loggedIn = (JSON.parse(auth?.stdout ?? "") as { loggedIn?: unknown }).loggedIn;
    } catch {
      loggedIn = undefined;
    }
    if (loggedIn === false) throw error;
    throw new UsageReadError("invalid_response");
  }
}
