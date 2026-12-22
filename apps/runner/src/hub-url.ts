import { connectionUrl } from "@quartetto/core/pure/connection";

export function resolveHubUrl(envValue: string | null | undefined): string {
  if (!envValue?.trim()) throw new Error("接続設定の hub_url または QT_HUB_URL が必要です");
  return connectionUrl(envValue.trim());
}
