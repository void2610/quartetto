import { isSlug } from "./ids.js";
import { type Operations, parseOperations } from "./operations.js";

export const CONNECTION_INVITATION_TTL_MS = 15 * 60_000;
export const MAX_DEPLOYMENT_INVITATIONS = 12;

export const CONNECTION_ROLES = ["hub", "relay", "runner"] as const;
export type ConnectionRole = (typeof CONNECTION_ROLES)[number];

export interface ConnectionKeyInfo {
  id: string;
  device: string;
  role: ConnectionRole;
  created_at: string;
  redeemed_at: string | null;
  revoked_at: string | null;
  invitation_expires_at: string;
}

export function connectionKeyState(
  key: { revoked_at?: unknown; redeemed_at?: unknown; invitation_expires_at?: unknown },
  now = Date.now(),
) {
  if (key.revoked_at) return "失効";
  if (key.redeemed_at) return "有効";
  return Date.parse(String(key.invitation_expires_at)) > now ? "招待中" : "期限切れ";
}

export interface ConnectionProfile {
  operations?: Operations;
  hub_url: string;
  host?: string;
  token_files?: Partial<Record<ConnectionRole, string>>;
}
export type ConnectionEnv = Record<string, string | undefined>;

export function tokenVariable(role: ConnectionRole) {
  return `QT_${role.toUpperCase()}_TOKEN_FILE`;
}

export function parseHubTokenText(text: string): string | null {
  const token = text.trim();
  // HTTP ヘッダーに載せるため、空白と制御文字を含まない ASCII の印字可能文字だけを受ける。
  return /^[!-~]+$/.test(token) ? token : null;
}

function object(value: unknown, allowed: readonly string[]): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => allowed.includes(key))
  );
}

export function connectionUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Hub の URL が不正です");
  }
  if (
    !/^(?:[a-z0-9._-]+|\[[a-f0-9:]+\])$/i.test(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    )
  )
    throw new Error(
      "Hub の接続先には HTTPS のオリジンを指定してください。ローカルでは HTTP も使えます",
    );
  return url.origin;
}

export function parseProfile(text: string): ConnectionProfile {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("接続設定を JSON として読めません");
  }
  if (
    !object(value, ["hub_url", "host", "token_files", "operations"]) ||
    typeof value.hub_url !== "string"
  )
    throw new Error("接続設定には hub_url、host、token_files、operations だけを書けます");
  if (value.host !== undefined && (typeof value.host !== "string" || !isSlug(value.host)))
    throw new Error("接続設定の host が不正です");
  const files = value.token_files;
  if (
    files !== undefined &&
    (!object(files, [...CONNECTION_ROLES, "request"]) ||
      Object.values(files).some(
        (v) =>
          typeof v !== "string" || !v.trim() || /[\r\n\0]/.test(v) || v.split("/").includes(".."),
      ))
  )
    throw new Error("token_files には用途ごとに鍵ファイルのパスを指定してください");
  return {
    hub_url: connectionUrl(value.hub_url),
    ...(value.operations !== undefined ? { operations: parseOperations(value.operations) } : {}),
    host: value.host,
    // Ignore retired key paths so existing devices upgrade without re-registration.
    token_files: files
      ? (Object.fromEntries(
          Object.entries(files).filter(([key]) => key !== "request"),
        ) as ConnectionProfile["token_files"])
      : undefined,
  };
}

function expand(path: string, home?: string) {
  if (!path.startsWith("~/")) return path;
  if (!home) throw new Error("鍵のパスを解決するには HOME が必要です");
  return home + path.slice(1);
}
export function profilePath(env: ConnectionEnv): string | null {
  const path = env.QT_CONNECTION_FILE?.trim();
  if (path) return expand(path, env.HOME);
  const base = env.XDG_CONFIG_HOME?.trim() || (env.HOME ? `${env.HOME}/.config` : null);
  return base ? `${expand(base, env.HOME)}/quartetto/connection.json` : null;
}

export function runtimeDirectory(env: ConnectionEnv): string | null {
  const file = profilePath(env);
  if (!file) return null;
  // 標準の接続では既存の通知とデプロイ記録を引き継ぐ。
  if (env.HOME && file === profilePath({ HOME: env.HOME }))
    return `${env.HOME}/.local/share/quartetto`;
  const slash = file.lastIndexOf("/");
  return slash === -1 ? "runtime" : `${file.slice(0, slash)}/runtime`;
}

/** 環境変数が指す別の接続先に、設定ファイルに紐づく鍵を送らない。 */
export function resolveConnection(
  role: ConnectionRole,
  env: ConnectionEnv,
  profile?: ConnectionProfile,
) {
  const override = env.QT_HUB_URL?.trim();
  const host = env.QT_RELAY_HOST?.trim() || profile?.host;
  const hubUrl = override || profile?.hub_url;
  const file = env[tokenVariable(role)]?.trim();
  const direct =
    role === "relay"
      ? env.RELAY_AGENT_TOKEN
      : role === "hub"
        ? (env.QT_HUB_TOKEN ?? env.HUB_TOKEN)
        : undefined;
  let tokenFile = file ? expand(file, env.HOME) : undefined;
  if (!tokenFile && !direct) {
    const path = profilePath(env);
    const configured = profile?.token_files?.[role];
    if (path && configured) {
      if (override && connectionUrl(override) !== profile.hub_url)
        throw new Error(
          `QT_HUB_URL が接続設定と異なります。${tokenVariable(role)} を明示してください`,
        );
      if (profile.host && host !== profile.host)
        throw new Error("QT_RELAY_HOST が接続設定と異なります");
      const expanded = expand(configured, env.HOME);
      tokenFile = expanded.startsWith("/")
        ? expanded
        : path.slice(0, path.lastIndexOf("/") + 1) + expanded;
    }
  }
  return { hubUrl, host, tokenFile };
}
