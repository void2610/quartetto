import {
  type ConnectionEnv,
  connectionUrl,
  parseProfile,
  profilePath,
  resolveConnection,
} from "@quartetto/core/pure/connection";
import { resolveOperations } from "@quartetto/core/pure/operations";
import type { Caps } from "./caps.js";
import { resolveHubTokenFile } from "./hub-token.js";

export function resolveHubUrl(envValue: string | null | undefined): string {
  if (!envValue?.trim()) throw new Error("接続設定の hub_url または QT_HUB_URL が必要です");
  return connectionUrl(envValue.trim());
}
