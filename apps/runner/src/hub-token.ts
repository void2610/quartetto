import { parseHubTokenText } from "@quartetto/core/pure/connection";
export { parseHubTokenText };

export function resolveHubTokenFile(envValue: string | null | undefined): string | null {
  const trimmed = (envValue ?? "").trim();
  return trimmed.length > 0 ? trimmed : null;
}
