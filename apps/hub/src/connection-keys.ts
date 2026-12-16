import {
  CONNECTION_INVITATION_TTL_MS,
  CONNECTION_ROLES,
  type ConnectionKeyInfo,
  type ConnectionRole,
  MAX_DEPLOYMENT_INVITATIONS,
} from "@quartetto/core/pure/connection";
import { SLUG_RE } from "@quartetto/core/pure/ids";
import { z } from "zod";
import { sha256Hex } from "./auth.js";
import { now } from "./db/helpers.js";
import type { Env } from "./env.js";
import { ApiError, notFound } from "./errors.js";
import { runnerHosts, runnerKeyMatches } from "./runner-hosts.js";

export interface ConnectionKey {
  kind: "connection_key";
  id: string;
  device: string;
  role: ConnectionRole;
}

const INSERT_INVITE =
  "INSERT INTO connection_keys (id,role,device,invitation_hash,invitation_expires_at,created_at) VALUES (?,?,?,?,?,?)";
const META = "id,device,role,created_at,redeemed_at,revoked_at,invitation_expires_at";
export const isDeviceToken = (token: string) => /^qtd_[a-f0-9]{64}$/.test(token);

function secret(prefix: string) {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return prefix + Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("");
}
async function validateDevice(env: Env, role: ConnectionRole, device: string) {
  const db = env.DB;
  if (
    role === "runner" &&
    !runnerHosts(env).includes(device) &&
    !(await db
      .prepare("SELECT 1 FROM runner_nodes WHERE host_id=? AND pending_hash IS NULL")
      .bind(device)
      .first())
  )
    throw new ApiError("validation_failed", "Runner の登録先とホスト ID が一致しません");
  if (
    (role === "relay" || role === "runner") &&
    !(await db.prepare("SELECT 1 FROM hosts WHERE id=?").bind(device).first())
  )
    throw notFound("host");
}

// 実行用の鍵を替えると古い鍵の Runner は報告できなくなるため、作業中の台では替えさせない。
const RUNNER_BUSY = `EXISTS(SELECT 1 FROM worker_starts WHERE host_id=? AND status IN ('starting','running','held'))`;
const runnerBusyMessage = (device: string) =>
  `${device} で動いている作業があります。終わってから実行用の鍵を替えてください`;

async function assertRunnerIdle(db: D1Database, device: string) {
  if (await db.prepare(`SELECT ${RUNNER_BUSY} AS busy`).bind(device).first<number>("busy"))
    throw new ApiError("precondition_failed", runnerBusyMessage(device));
}

export async function inviteDevice(env: Env, role: ConnectionRole, device: string) {
  await validateDevice(env, role, device);
  if (role === "runner") await assertRunnerIdle(env.DB, device);
  const db = env.DB;
  const id = `dev_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const invitation = secret("qti_");
  const ts = now();
  const expires = new Date(Date.parse(ts) + CONNECTION_INVITATION_TTL_MS).toISOString();
  await db
    .prepare(INSERT_INVITE)
    .bind(id, role, device, await sha256Hex(invitation), expires, ts)
    .run();
  return { id, role, device, invitation, invitation_expires_at: expires };
}

const deploymentInvites = z
  .object({
    hub_url: z.string(),
    created_at: z.string().datetime(),
    items: z
      .array(
        z
          .object({
            id: z.string().regex(/^dev_[0-9a-f]{16}$/),
            device: z.string().regex(SLUG_RE),
            role: z.enum(CONNECTION_ROLES),
            invitation_hash: z.string().regex(/^[a-f0-9]{64}$/),
          })
          .strict(),
      )
      .min(1)
      .max(MAX_DEPLOYMENT_INVITATIONS),
  })
  .strict();

// 管理用の鍵を端末へ配らず、デプロイ側で指定した招待だけを通常の引換処理へ渡す。
async function stageDeploymentInvite(env: Env, origin: string, hash: string, ts: string) {
  if (!env.CONNECTION_INVITES) return;
  let data: unknown;
  try {
    data = JSON.parse(env.CONNECTION_INVITES);
  } catch {
    return;
  }
  const bundle = deploymentInvites.safeParse(data);
  if (!bundle.success || bundle.data.hub_url !== origin) return;
  const { created_at, items } = bundle.data;
  const expires = Date.parse(created_at) + CONNECTION_INVITATION_TTL_MS;
  if (Date.parse(created_at) > Date.parse(ts) || expires <= Date.parse(ts)) return;
  const matches = items.filter((item) => item.invitation_hash === hash);
  const item = matches[0];
  if (matches.length !== 1 || !item || items.some((i) => i !== item && i.id === item.id)) return;
  await validateDevice(env, item.role, item.device);
  // 使用済み・失効済みの ID も行が残るので、同じ招待を再登録できない。
  return env.DB.prepare(`${INSERT_INVITE} ON CONFLICT DO NOTHING`).bind(
    item.id,
    item.role,
    item.device,
    hash,
    new Date(expires).toISOString(),
    created_at,
  );
}

// 引換コードの消去と鍵の登録を分けると、同時に届いた引換が両方通る。
export async function redeemDevice(env: Env, authorization: string | undefined, origin: string) {
  const db = env.DB;
  const code = authorization?.match(/^Bearer (qti_[a-f0-9]{64})$/)?.[1];
  const invalid = () => new ApiError("unauthorized", "招待が無効、期限切れ、または使用済みです");
  if (!code) throw invalid();
  const token = secret("qtd_");
  const ts = now();
  const hash = await sha256Hex(code);
  const stage = await stageDeploymentInvite(env, origin, hash, ts);
  const exchange = db
    .prepare(`UPDATE connection_keys SET key_hash=?,invitation_hash=NULL,redeemed_at=?
    WHERE invitation_hash=? AND revoked_at IS NULL AND redeemed_at IS NULL AND invitation_expires_at>?
      AND NOT (role='runner' AND EXISTS(SELECT 1 FROM worker_starts s WHERE s.host_id=connection_keys.device
        AND s.status IN ('starting','running','held')))
    RETURNING id,role,device`)
    .bind(await sha256Hex(token), ts, hash, ts);
  type Issued = Pick<ConnectionKeyInfo, "id" | "role" | "device">;
  const row = stage
    ? (await db.batch<Issued>([stage, exchange]))[1]?.results[0]
    : await exchange.first<Issued>();
  if (!row) {
    // 招待は使わずに残し、作業が終わってから同じコードで引き換えられるようにする。
    const pending = await db
      .prepare(
        "SELECT device FROM connection_keys WHERE invitation_hash=? AND role='runner' AND revoked_at IS NULL AND redeemed_at IS NULL AND invitation_expires_at>?",
      )
      .bind(hash, ts)
      .first<string>("device");
    if (pending) throw new ApiError("precondition_failed", runnerBusyMessage(pending));
    throw invalid();
  }
  return { ...row, token };
}

export async function findDevice(db: D1Database, hash: string): Promise<ConnectionKey | null> {
  const row = await db
    .prepare("SELECT id,device,role FROM connection_keys WHERE key_hash=? AND revoked_at IS NULL")
    .bind(hash)
    .first<Pick<ConnectionKeyInfo, "id" | "role" | "device">>();
  return row ? { kind: "connection_key", ...row } : null;
}

export async function listDevices(db: D1Database) {
  const { results } = await db
    .prepare(`SELECT ${META} FROM connection_keys ORDER BY created_at DESC,id`)
    .all<ConnectionKeyInfo>();
  return results;
}

export async function revokeDevice(env: Env, id: string) {
  const row = await env.DB.prepare(
    `UPDATE connection_keys SET revoked_at=COALESCE(revoked_at,?),invitation_hash=NULL,key_hash=NULL WHERE id=? RETURNING ${META}`,
  )
    .bind(now(), id)
    .first<ConnectionKeyInfo>();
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

async function runnerAllows(env: Env, key: ConnectionKey, req: Request) {
  const { device } = key;
  if (!(await runnerKeyMatches(env, device, key.id))) return false;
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
      WHERE l.${column}=? AND s.host_id=? AND s.status IN ('starting','running','held') AND l.status='active'`)
      .bind(value, device)
      .first());
  }
  if (
    req.method === "POST" &&
    /^\/v1\/leases\/lse_[0-9a-f]+\/instructions\/(claim|result|seal)$/.test(path)
  )
    return true;
  if (
    req.method === "POST" &&
    (path === "/v1/organizer/tokens" ||
      /^\/v1\/organizer\/tokens\/org_[0-9a-f]{16}\/revoke$/.test(path))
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
      if (path === "/v1/connections/runner" && ["GET", "POST"].includes(req.method)) return true;
      return runnerAllows(env, key, req);
    case "request":
      return isStartRequest(req.method, path);
  }
}
