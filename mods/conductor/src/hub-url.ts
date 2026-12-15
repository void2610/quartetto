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

export async function readSessionSettings(caps: Pick<Caps, "fsRead" | "fsExists" | "processRun">) {
  const env: ConnectionEnv = {};
  // 鍵の値を含む環境変数を一括で取得しない。
  await Promise.all(
    [
      "HOME",
      "XDG_CONFIG_HOME",
      "QT_CONNECTION_FILE",
      "QT_HUB_URL",
      "QT_HUB_TOKEN_FILE",
      "QT_RELAY_HOST",
      "QT_REPOSITORY",
      "QT_ORGANIZER_ENVIRONMENT_ID",
    ].map(async (name) => {
      const result = await caps.processRun(["printenv", name]).catch(() => null);
      if (result?.exitCode === 0) env[name] = result.stdout.trim();
    }),
  );
  const path = profilePath(env);
  let profile: ReturnType<typeof parseProfile> | undefined;
  if (path && (env.QT_CONNECTION_FILE || (await caps.fsExists(path)))) {
    const text = await caps.fsRead(path).catch(() => {
      throw new Error("接続設定を読み取れません");
    });
    profile = parseProfile(text);
  }
  return { env, profile, operations: resolveOperations(env, profile?.operations) };
}

export function sessionConnection({
  env,
  profile,
}: Awaited<ReturnType<typeof readSessionSettings>>) {
  const { hubUrl, tokenFile, host } = resolveConnection("hub", env, profile);
  return { hubUrl: resolveHubUrl(hubUrl), tokenFile: resolveHubTokenFile(tokenFile), host };
}
