import type { UsageWindow } from "@quartetto/core/pure/usage";
import { type UsageReader, isoOrNull } from "./usage-common.js";

const ANTIGRAVITY_USAGE_TIMEOUT_MS = 60_000;
/** agy usage の窓の名前を、Console と水準の境目が読む窓の種類へ */
const AGY_WINDOW_KINDS: Record<string, string> = { "5h": "five_hour", weekly: "seven_day" };

/** agy usage --json の出力から、Worker のモデルが使う組の窓を 5時間・1週間の順で取り出す */
export function parseAgyUsage(stdout: string, model: string | null): UsageWindow[] {
  // 組ごとに枠が別で、既定のモデルは Gemini の組を使う
  const group = model && /claude|gpt/i.test(model) ? /claude|gpt/i : /gemini/i;
  try {
    const out = JSON.parse(stdout.trim()) as { command?: { data?: { groups?: unknown } } };
    const groups = out.command?.data?.groups;
    if (!Array.isArray(groups)) return [];
    const windows: UsageWindow[] = [];
    for (const g of groups as { name?: unknown; buckets?: unknown }[]) {
      if (typeof g?.name !== "string" || !group.test(g.name) || !Array.isArray(g.buckets)) continue;
      for (const b of g.buckets as Record<string, unknown>[]) {
        const kind = typeof b?.window === "string" ? AGY_WINDOW_KINDS[b.window] : undefined;
        if (!kind || typeof b.remaining_fraction !== "number") continue;
        windows.push({
          kind,
          percent_used: Math.round((1 - b.remaining_fraction) * 1000) / 10,
          resets_at: isoOrNull(b.reset_time),
        });
      }
    }
    const order = ["five_hour", "seven_day"];
    return windows.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  } catch {
    return [];
  }
}

/** Conductor の台の agy で測る。枠はアカウントごとなので、どの台で測っても同じ値になる */
export const readAgyUsage: UsageReader = async (caps, agent) => {
  const model = typeof agent.config?.model === "string" ? agent.config.model : null;
  const r = await caps
    .processRun(["sh", "-c", 'PATH="/opt/homebrew/bin:$PATH" exec agy usage --json'], {
      timeoutMs: ANTIGRAVITY_USAGE_TIMEOUT_MS,
    })
    .catch(() => null);
  if (!r || r.exitCode !== 0) return [];
  return parseAgyUsage(r.stdout, model);
};
