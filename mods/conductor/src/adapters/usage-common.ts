import type { UsageWindow } from "@quartetto/core/pure/usage";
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

export function isoOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}
