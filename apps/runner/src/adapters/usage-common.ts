import type { UsageFailure, UsageWindow } from "@quartetto/core/pure/usage";
import type { Caps } from "../caps.js";

export interface AgentSummary {
  id: string;
  kind?: string;
  pool_id?: string | null;
  enabled?: boolean;
  config?: { ssh_host?: unknown; control_host?: unknown; model?: unknown; cli_path?: unknown };
}

export type UsageReader = (
  caps: Caps,
  agent: AgentSummary,
  hubUrl: string,
) => Promise<UsageWindow[]>;

export class UsageReadError extends Error {
  constructor(
    readonly reason: UsageFailure,
    message: string = reason,
  ) {
    super(message);
  }
}

/** 計測先が別の操作で塞がっていて、今回は測れなかったことを表す。失敗として記録しない */
export class UsageBusy extends Error {}

export function checkUsageCommand(result: { exitCode: number; stderr?: string }): void {
  if (result.exitCode === 0) return;
  if (result.exitCode === 124) throw new UsageReadError("timeout");
  if ([126, 127].includes(result.exitCode)) throw new UsageReadError("configuration");
  if (
    /not logged in|login required|not authenticated|unauthenticated|please (?:log|sign) in/i.test(
      result.stderr ?? "",
    )
  )
    throw new UsageReadError("unauthenticated");
  throw new UsageReadError("command_failed");
}

export function usageFailureReason(error: unknown): UsageFailure {
  if (error instanceof UsageReadError) return error.reason;
  if (
    error instanceof Error &&
    (error.name === "TimeoutError" ||
      /timed? ?out|時間切れ|タイムアウト|exit 28\b/i.test(error.message))
  )
    return "timeout";
  return "unavailable";
}

export async function readUsage(
  reader: UsageReader,
  caps: Caps,
  agent: AgentSummary,
  hubUrl: string,
): Promise<
  | { ok: true; windows: UsageWindow[] }
  | { ok: false; reason: UsageFailure }
  | { ok: false; busy: true }
> {
  try {
    const windows = await reader(caps, agent, hubUrl);
    if (
      !windows.length ||
      windows.some((w) => !w.kind || !Number.isFinite(w.percent_used) || w.percent_used < 0)
    )
      return { ok: false, reason: "invalid_response" };
    return { ok: true, windows };
  } catch (error) {
    if (error instanceof UsageBusy) return { ok: false, busy: true };
    return { ok: false, reason: usageFailureReason(error) };
  }
}

export function isoOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}
