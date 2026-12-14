// Muse 専用の鍵 (範囲つきトークン)。D1 には SHA-256 だけを置き、平文は発行時に1度だけ返す
import { generateId } from "@quartetto/core/pure/ids";
import { sha256Hex } from "./auth.js";
import { now, parseJson } from "./db/helpers.js";

export const MUSE_KEY_PREFIX = "qtm_";

export interface MuseKeyPrincipal {
  kind: "muse_key";
  id: string;
  hosts: string[];
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return `${MUSE_KEY_PREFIX}${btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}`;
}

export interface MuseKeyRow {
  id: string;
  name: string;
  hosts: string[];
  created_at: string;
  revoked_at: string | null;
}

interface MuseKeyDbRow {
  id: string;
  name: string;
  hosts: string;
  created_at: string;
  revoked_at: string | null;
}

function rowOut(row: MuseKeyDbRow): MuseKeyRow {
  return { ...row, hosts: parseJson<string[]>(row.hosts, []) };
}

export async function issueMuseKey(
  db: D1Database,
  name: string,
  hosts: string[],
): Promise<MuseKeyRow & { key: string }> {
  const key = randomToken();
  const row: MuseKeyDbRow = {
    id: generateId("museKey"),
    name,
    hosts: JSON.stringify(hosts),
    created_at: now(),
    revoked_at: null,
  };
  await db
    .prepare(
      "INSERT INTO muse_keys (id, name, token_hash, hosts, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(row.id, row.name, await sha256Hex(key), row.hosts, row.created_at)
    .run();
  return { ...rowOut(row), key };
}

export async function listMuseKeys(db: D1Database): Promise<MuseKeyRow[]> {
  const { results } = await db
    .prepare("SELECT id, name, hosts, created_at, revoked_at FROM muse_keys ORDER BY created_at")
    .all<MuseKeyDbRow>();
  return results.map(rowOut);
}

export async function revokeMuseKey(db: D1Database, id: string): Promise<MuseKeyRow | null> {
  await db
    .prepare("UPDATE muse_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
    .bind(now(), id)
    .run();
  const row = await db
    .prepare("SELECT id, name, hosts, created_at, revoked_at FROM muse_keys WHERE id = ?")
    .bind(id)
    .first<MuseKeyDbRow>();
  return row ? rowOut(row) : null;
}

/** 提示されたトークンのハッシュで、取り消されていない鍵を引く */
export function d1MuseKeyLookup(
  db: D1Database,
): (tokenHash: string) => Promise<MuseKeyPrincipal | null> {
  return async (tokenHash) => {
    const row = await db
      .prepare("SELECT id, hosts FROM muse_keys WHERE token_hash = ? AND revoked_at IS NULL")
      .bind(tokenHash)
      .first<{ id: string; hosts: string }>();
    if (!row) return null;
    return { kind: "muse_key", id: row.id, hosts: parseJson<string[]>(row.hosts, []) };
  };
}

const RELAY_PATH = /^\/v1\/relay\/([^/]+)\/(?:status|open|ws|[^/]+\/(?:up|down|close))$/;
const RELAY_METHODS: Record<string, string> = {
  status: "GET",
  open: "POST",
  ws: "GET",
  up: "POST",
  down: "GET",
  close: "POST",
};

/** /v1/ssh/cert の host は本文にあるため、ここでは通すかだけを決め、host は経路側で確かめる */
export function museKeyAllows(method: string, path: string, hosts: string[]): boolean {
  if (method === "POST" && path === "/v1/ssh/cert") return true;
  if (method === "POST" && path === "/v1/organizer/token") return true;
  if (method === "GET" && (path === "/v1/muse/hosts" || path === "/v1/muse/tool")) return true;
  const relay = RELAY_PATH.exec(path);
  if (!relay) return false;
  const action = path.split("/").pop() ?? "";
  return hosts.includes(decodeURIComponent(relay[1] ?? "")) && RELAY_METHODS[action] === method;
}

/** 鍵に許す host を置き換える。鍵の平文は変わらないので、Muse の側の設定は触らずに済む */
export async function setMuseKeyHosts(
  db: D1Database,
  id: string,
  hosts: string[],
): Promise<MuseKeyRow | null> {
  await db
    .prepare("UPDATE muse_keys SET hosts = ? WHERE id = ? AND revoked_at IS NULL")
    .bind(JSON.stringify(hosts), id)
    .run();
  const row = await db
    .prepare("SELECT id, name, hosts, created_at, revoked_at FROM muse_keys WHERE id = ?")
    .bind(id)
    .first<MuseKeyDbRow>();
  return row ? rowOut(row) : null;
}
