import type { ConnectionRole } from "@quartetto/core/pure/connection";
import { sha256Hex } from "./auth.js";
import { now } from "./db/helpers.js";
import type { Env } from "./env.js";
import { ApiError, notFound } from "./errors.js";

export interface ConnectionKey {
  kind: "connection_key";
  id: string;
  device: string;
  role: ConnectionRole;
}
interface KeyRecord {
  id: string;
  device: string;
  role: ConnectionRole;
  created_at: string;
  redeemed_at: string | null;
  revoked_at: string | null;
  invitation_expires_at: string;
}

const META = "id,device,role,created_at,redeemed_at,revoked_at,invitation_expires_at";
export const isDeviceToken = (token: string) => /^qtd_[a-f0-9]{64}$/.test(token);
const invitationTtlMs = 15 * 60_000;

function secret(prefix: string) {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return prefix + Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("");
}
export async function inviteDevice(env: Env, role: ConnectionRole, device: string) {
  const db = env.DB;
  if (role === "runner" && device !== env.START_RUNNER_HOST)
    throw new ApiError("validation_failed", "Runner の登録先とホスト ID が一致しません");
  if (
    (role === "relay" || role === "runner") &&
    !(await db.prepare("SELECT 1 FROM hosts WHERE id=?").bind(device).first())
  )
    throw notFound("host");
  const id = `dev_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const invitation = secret("qti_");
  const ts = now();
  const expires = new Date(Date.parse(ts) + invitationTtlMs).toISOString();
  await db
    .prepare(
      "INSERT INTO connection_keys (id,role,device,invitation_hash,invitation_expires_at,created_at) VALUES (?,?,?,?,?,?)",
    )
    .bind(id, role, device, await sha256Hex(invitation), expires, ts)
    .run();
  return { id, role, device, invitation, invitation_expires_at: expires };
}

// 引換コードの消去と鍵の登録を分けると、同時に届いた引換が両方通る。
export async function redeemDevice(db: D1Database, authorization: string | undefined) {
  const code = authorization?.match(/^Bearer (qti_[a-f0-9]{64})$/)?.[1];
  const invalid = () => new ApiError("unauthorized", "招待が無効、期限切れ、または使用済みです");
  if (!code) throw invalid();
  const token = secret("qtd_");
  const ts = now();
  const row = await db
    .prepare(`UPDATE connection_keys SET key_hash=?,invitation_hash=NULL,redeemed_at=?
    WHERE invitation_hash=? AND revoked_at IS NULL AND redeemed_at IS NULL AND invitation_expires_at>?
    RETURNING id,role,device`)
    .bind(await sha256Hex(token), ts, await sha256Hex(code), ts)
    .first<Pick<KeyRecord, "id" | "role" | "device">>();
  if (!row) throw invalid();
  return { ...row, token };
}

export async function findDevice(db: D1Database, hash: string): Promise<ConnectionKey | null> {
  const row = await db
    .prepare("SELECT id,device,role FROM connection_keys WHERE key_hash=? AND revoked_at IS NULL")
    .bind(hash)
    .first<Pick<KeyRecord, "id" | "role" | "device">>();
  return row ? { kind: "connection_key", ...row } : null;
}

export async function listDevices(db: D1Database) {
  const { results } = await db
    .prepare(`SELECT ${META} FROM connection_keys ORDER BY created_at DESC,id`)
    .all<KeyRecord>();
  return results;
}

export async function revokeDevice(env: Env, id: string) {
  const row = await env.DB.prepare(
    `UPDATE connection_keys SET revoked_at=COALESCE(revoked_at,?),invitation_hash=NULL,key_hash=NULL WHERE id=? RETURNING ${META}`,
  )
    .bind(now(), id)
    .first<KeyRecord>();
  if (!row) throw notFound("connection");
  if (row.role === "relay" && row.redeemed_at && env.RELAY_HUB) {
    const response = await env.RELAY_HUB.getByName(row.device).fetch(
      `https://relay/relay/${row.device}/disconnect-device`,
      { method: "POST", body: row.id },
    );
    if (!response.ok)
      throw new ApiError("internal", "鍵は失効しました。中継の切断を再試行してください");
  }
  return row;
}

export function isStartRequest(method: string, path: string) {
  return (
    (method === "POST" && path === "/v1/starts") ||
    (method === "GET" && /^\/v1\/starts\/[a-zA-Z0-9_-]+$/.test(path))
  );
}

async function runnerAllows(env: Env, device: string, req: Request) {
  if (device !== env.START_RUNNER_HOST) return false;
  const { pathname: path, searchParams } = new URL(req.url);
  if (path.startsWith(`/v1/runner/${device}/`)) return true;
  const owns = async (taskId: string | null, leaseId?: string) => {
    if (!taskId) return false;
    return !!(await env.DB.prepare(`SELECT 1 FROM worker_starts WHERE task_id=? AND host_id=?
      AND status IN ('starting','running','held') AND (? IS NULL OR lease_id=?)`)
      .bind(taskId, device, leaseId ?? null, leaseId ?? null)
      .first());
  };
  if (req.method === "GET") {
    if (
      path === `/v1/hosts/${device}` ||
      path === "/v1/deploys" ||
      (path === "/v1/prs" && !!searchParams.get("ref")) ||
      path === "/v1/ci/verify" ||
      path === "/v1/projects" ||
      (path === "/v1/leases" && searchParams.get("status") === "active")
    )
      return true;
    if (path === "/v1/artifacts") return owns(searchParams.get("task_id"));
    const match = path.match(/^\/v1\/(tasks|leases|projects|agents|providers)\/([a-z0-9_-]+)$/);
    if (!match) return false;
    const [, type, value] = match;
    const column =
      type === "tasks"
        ? "task_id"
        : type === "leases"
          ? "id"
          : type === "projects"
            ? "project_id"
            : type === "providers"
              ? "provider_id"
              : "agent_id";
    return !!(await env.DB.prepare(`SELECT 1 FROM leases l JOIN worker_starts s ON s.lease_id=l.id
      WHERE l.${column}=? AND l.host_id=? AND l.status='active'`)
      .bind(value, device)
      .first());
  }
  if (
    req.method === "POST" &&
    /^\/v1\/leases\/lse_[0-9a-f]+\/instructions\/(claim|result|seal)$/.test(path)
  )
    return true;
  if (req.method === "POST" && path === "/v1/media") return owns(searchParams.get("task_id"));
  if (req.method === "POST" && path === "/v1/agenda") {
    const body = await req
      .clone()
      .json<{ kind?: unknown; ref?: unknown; attachments?: unknown }>()
      .catch(() => null);
    return (
      body?.kind === "question_to_human" &&
      typeof body.ref === "string" &&
      !body.attachments &&
      (await owns(body.ref))
    );
  }
  if (req.method === "PUT" && path === "/v1/artifacts") {
    const body = await req
      .clone()
      .json<{ lease_id?: unknown; task_id?: unknown; kind?: unknown }>()
      .catch(() => null);
    return (
      typeof body?.task_id === "string" &&
      typeof body.lease_id === "string" &&
      body.kind !== "human_done" &&
      (await owns(body.task_id, body.lease_id))
    );
  }
  return false;
}

export async function connectionAllows(env: Env, key: ConnectionKey, req: Request) {
  const path = new URL(req.url).pathname;
  if (req.method === "GET" && path === "/v1/connections/self") return true;
  switch (key.role) {
    case "hub":
      return !["/v1/connections", "/v1/runner/", "/v1/muse-keys"].some((prefix) =>
        path.startsWith(prefix),
      );
    case "relay":
      return false;
    case "runner":
      return runnerAllows(env, key.device, req);
    case "request":
      return isStartRequest(req.method, path);
  }
}
