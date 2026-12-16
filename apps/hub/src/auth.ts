// Bearer トークン認証 (H-03)。比較は定数時間 (両者の SHA-256 を比較)。
import type { ConnectionKey } from "./connection-keys.js";
import { addEvent, parseJson } from "./db/helpers.js";
import { ApiError } from "./errors.js";
import type { MuseKeyPrincipal } from "./muse-keys.js";
import type { OrganizerTokenPrincipal } from "./organizer-tokens.js";

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function equalHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function presentedToken(header: string | undefined): string | null {
  if (!header?.startsWith("Bearer ")) return null;
  return header.slice("Bearer ".length);
}

export async function verifyBearer(header: string | undefined, expected: string): Promise<boolean> {
  const presented = presentedToken(header);
  if (presented === null) return false;
  const [a, b] = await Promise.all([sha256Hex(presented), sha256Hex(expected)]);
  return equalHex(a, b);
}

/** RELAY_AGENT_TOKENS は ホスト名 → トークン の JSON */
export function parseRelayAgentTokens(raw: string | undefined): Record<string, string> {
  const parsed = parseJson<Record<string, unknown>>(raw, {});
  const tokens: Record<string, string> = {};
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return tokens;
  for (const [host, value] of Object.entries(parsed)) {
    if (typeof value === "string" && value) tokens[host] = value;
  }
  return tokens;
}

export type AuthPrincipal =
  | { kind: "hub_token" }
  | { kind: "request_token" }
  | ConnectionKey
  | { kind: "relay_token"; host: string }
  | MuseKeyPrincipal
  | OrganizerTokenPrincipal;

export interface AuthSecrets {
  HUB_TOKEN?: string;
  RELAY_AGENT_TOKENS?: string;
}

/** ローカルの Conductor にはプロキシのトークン注入がなく、新しい秘密も増やさないため relay トークンも受ける (FIX-32) */
export async function authenticate(
  header: string | undefined,
  secrets: AuthSecrets,
  lookupMuseKey?: (tokenHash: string) => Promise<MuseKeyPrincipal | null>,
  lookupOrganizerToken?: (tokenHash: string) => Promise<OrganizerTokenPrincipal | null>,
): Promise<AuthPrincipal> {
  const relayTokens = Object.entries(parseRelayAgentTokens(secrets.RELAY_AGENT_TOKENS));
  if (!secrets.HUB_TOKEN && relayTokens.length === 0) {
    throw new ApiError("internal", "HUB_TOKEN is not configured");
  }
  const presented = presentedToken(header);
  if (presented === null) {
    throw new ApiError("unauthorized", "invalid or missing bearer token");
  }
  const presentedHash = await sha256Hex(presented);
  // どれと一致したかが時間に出ないよう、候補はすべて比べる
  let principal: AuthPrincipal | null = null;
  if (secrets.HUB_TOKEN && equalHex(presentedHash, await sha256Hex(secrets.HUB_TOKEN))) {
    principal = { kind: "hub_token" };
  }
  for (const [host, token] of relayTokens) {
    const matched = equalHex(presentedHash, await sha256Hex(token));
    if (matched && principal === null) principal = { kind: "relay_token", host };
  }
  if (principal === null && lookupMuseKey) principal = await lookupMuseKey(presentedHash);
  if (principal === null && lookupOrganizerToken) {
    principal = await lookupOrganizerToken(presentedHash);
  }
  if (principal === null) {
    throw new ApiError("unauthorized", "invalid or missing bearer token");
  }
  return principal;
}

/** relay トークンでの認証を記録する間隔。毎回書くと起床ループのたびに全体イベントが増えるため */
export const RELAY_AUTH_RECORD_INTERVAL_MS = 60 * 60_000;

/** isolate ごとの控えで D1 への問い合わせを省き、isolate をまたぐ重複は D1 の直近の記録で防ぐ */
export interface RelayAuthStore {
  hasRecentEvent: (host: string, sinceIso: string) => Promise<boolean>;
  addEvent: (type: string, payload: Record<string, unknown>) => Promise<unknown>;
}

export type RelayAuthRecorder = (
  store: RelayAuthStore,
  host: string,
  request: { method: string; path: string },
  now?: Date,
) => Promise<boolean>;

export function createRelayAuthRecorder(
  intervalMs: number = RELAY_AUTH_RECORD_INTERVAL_MS,
): RelayAuthRecorder {
  const lastRecorded = new Map<string, number>();
  return async (store, host, request, now = new Date()) => {
    const nowMs = now.getTime();
    const last = lastRecorded.get(host);
    if (last !== undefined && nowMs - last < intervalMs) return false;
    lastRecorded.set(host, nowMs);
    const since = new Date(nowMs - intervalMs).toISOString();
    if (await store.hasRecentEvent(host, since)) return false;
    await store.addEvent("auth.relay_token", {
      host,
      method: request.method,
      path: request.path,
    });
    return true;
  };
}

export function d1RelayAuthStore(db: D1Database): RelayAuthStore {
  return {
    hasRecentEvent: async (host, since) =>
      (await db
        .prepare(
          "SELECT 1 FROM events WHERE task_id IS NULL AND lease_id IS NULL AND type = 'auth.relay_token' AND json_extract(payload, '$.host') = ? AND created_at > ? LIMIT 1",
        )
        .bind(host, since)
        .first()) !== null,
    addEvent: (type, payload) => addEvent(db, {}, type, payload),
  };
}
