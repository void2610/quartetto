import { readFileSync } from "node:fs";
import {
  type ConnectionProfile,
  type ConnectionRole,
  connectionUrl,
  parseHubTokenText,
  parseProfile,
  profilePath,
  resolveConnection,
  tokenVariable,
} from "@quartetto/core/pure/connection";

import { resolveOperations } from "@quartetto/core/pure/operations";

export function readProfile(env: NodeJS.ProcessEnv): ConnectionProfile | undefined {
  const path = profilePath(env);
  if (!path) return;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !env.QT_CONNECTION_FILE?.trim())
      return;
    throw new Error(
      "接続設定を読み取れません。QT_CONNECTION_FILE とファイルの権限を確認してください",
    );
  }
  return parseProfile(text);
}

export type TokenReader = (path: string) => string | undefined;
export const readText: TokenReader = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

export function connection(
  role: ConnectionRole,
  env: NodeJS.ProcessEnv = process.env,
  read: TokenReader = readText,
) {
  const profile = readProfile(env);
  const { hubUrl, host, tokenFile } = resolveConnection(role, env, profile);
  if (!hubUrl) throw new Error("QT_HUB_URL が設定されていません");
  const variable = tokenVariable(role);
  const direct =
    role === "hub"
      ? (env.QT_HUB_TOKEN ?? env.HUB_TOKEN)
      : role === "relay"
        ? env.RELAY_AGENT_TOKEN
        : undefined;
  function token() {
    let text: string | undefined;
    if (tokenFile) {
      try {
        text = read(tokenFile);
      } catch {
        text = undefined;
      }
      if (text === undefined) throw new Error(`${variable} (${tokenFile}) を読めませんでした`);
    } else {
      text = direct;
      if (!text) throw new Error(`${variable} が設定されていません`);
    }
    const value = parseHubTokenText(text);
    if (!value)
      throw new Error(
        `${variable}${tokenFile ? ` (${tokenFile})` : ""} に有効なトークンがありません`,
      );
    return value;
  }
  return {
    hubUrl: connectionUrl(hubUrl),
    host,
    tokenFile,
    token,
    operations: resolveOperations(env, profile?.operations),
  };
}

export function requireHost(host: string | undefined) {
  if (!host) throw new Error("QT_RELAY_HOST が設定されていません");
  return host;
}
