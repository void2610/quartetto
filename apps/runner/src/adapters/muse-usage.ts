import type { UsageWindow } from "@quartetto/core/pure/usage";
import { runArgvOnHost } from "../host-shell.js";
import { hubGet } from "../hub-client.js";
import { museHostOf } from "./muse.js";
import { UsageBusy, UsageReadError, type UsageReader, checkUsageCommand } from "./usage-common.js";

const MUSE_USAGE_TIMEOUT_MS = 120_000;

/** qt-muse usage の出力 (JSON 1行) から窓を取り出す */
export function parseQtMuseUsage(stdout: string): UsageWindow[] {
  const line = stdout.trim().split("\n").filter(Boolean).pop() ?? "";
  try {
    const out = JSON.parse(line) as { windows?: unknown };
    if (!Array.isArray(out.windows)) return [];
    const windows: UsageWindow[] = [];
    for (const w of out.windows as Record<string, unknown>[]) {
      if (typeof w?.kind !== "string" || typeof w?.percent_used !== "number") continue;
      windows.push({
        kind: w.kind,
        percent_used: w.percent_used,
        resets_at: typeof w.resets_at === "string" ? w.resets_at : null,
        ...(typeof w.remaining === "string" ? { remaining: w.remaining } : {}),
      });
    }
    return windows;
  } catch {
    return [];
  }
}

function qtMuseState(stdout: string) {
  const line = stdout.trim().split("\n").filter(Boolean).pop() ?? "";
  try {
    const state = (JSON.parse(line) as { state?: unknown }).state;
    return typeof state === "string" ? state : null;
  } catch {
    return null;
  }
}

export const readMuseUsage: UsageReader = async (caps, agent, hubUrl) => {
  let host = agent.config?.ssh_host;
  if (agent.config?.control_host) {
    const hosts = await hubGet(caps.fetch, hubUrl, "/v1/hosts");
    try {
      host = museHostOf({ items: [agent] }, hosts);
    } catch (err) {
      throw new UsageReadError("configuration", String(err));
    }
  }
  if (typeof host !== "string" || !host) {
    throw new UsageReadError("configuration", `agent ${agent.id} の config.ssh_host がありません`);
  }
  const { result } = await runArgvOnHost(caps, host, ["qt-muse", "usage"], MUSE_USAGE_TIMEOUT_MS);
  const state = qtMuseState(result.stdout);
  if (state === "sign_in_required") throw new UsageReadError("unauthenticated");
  if (state === "busy") throw new UsageBusy("Muse のプロファイルを送信が使っています");
  checkUsageCommand(result);
  return parseQtMuseUsage(result.stdout);
};
