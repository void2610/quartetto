import {
  type ConnectionEnv,
  parseProfile,
  profilePath,
  resolveConnection,
} from "@quartetto/core/pure/connection";
import type { Caps } from "./caps.js";
import { resolveHubTokenFile } from "./hub-token.js";

// クラウドのセッションで接続先を設定しなくてもプロキシ経由で使えるようにする。
export const DEFAULT_HUB_URL = "https://quartetto-hub.example.workers.dev";

/** 環境変数 QT_HUB_URL の値から Hub の URL を決める。未設定・空・空白だけなら既定値 */
export function resolveHubUrl(envValue: string | null | undefined): string {
  const trimmed = (envValue ?? "").trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_HUB_URL;
}

export async function readSessionConnection(
  caps: Pick<Caps, "fsRead" | "fsExists" | "processRun">,
) {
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
  const { hubUrl, tokenFile, host } = resolveConnection("hub", env, profile);
  return { hubUrl: resolveHubUrl(hubUrl), tokenFile: resolveHubTokenFile(tokenFile), host };
}
