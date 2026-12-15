// 整理役の口だけに効く短い命のトークン。D1 には SHA-256 だけを置き、平文は発行・引換時に1度だけ返す
import { Hono } from "hono";
import { z } from "zod";
import { sha256Hex } from "./auth.js";
import { now } from "./db/helpers.js";
import type { Env, HubVariables } from "./env.js";
import { ApiError, notFound } from "./errors.js";

export const ORGANIZER_TOKEN_TTL_MS = 2 * 60 * 60_000;

export interface OrganizerTokenPrincipal {
  kind: "organizer_token";
  id: string;
  lease_id: string;
}

function randomSecret(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return `${prefix}${btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}`;
}

function generateOrganizerTokenId(): string {
  return `org_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

const issueSchema = z.object({
  lease_id: z.string().min(1).max(200),
  delivery: z.enum(["direct", "redeem"]),
});

const redeemSchema = z.object({
  code: z.string().min(1).max(500),
});

export async function issueOrganizerToken(
  db: D1Database,
  leaseId: string,
  delivery: "direct" | "redeem",
  runner?: string,
): Promise<
  | { id: string; token: string; expires_at: string }
  | { id: string; redeem_code: string; expires_at: string }
> {
  const id = generateOrganizerTokenId();
  const createdAt = now();
  const expiresAt = new Date(Date.parse(createdAt) + ORGANIZER_TOKEN_TTL_MS).toISOString();
  const direct = delivery === "direct";
  const secret = randomSecret(direct ? "qto_" : "qtr_");
  // 整理役として予約された起動中の lease に対して、指定された渡し方で一度だけ発行する。
  const guard = runner
    ? ` WHERE EXISTS(
    SELECT 1 FROM worker_starts s JOIN leases l ON l.id=s.lease_id JOIN tasks t ON t.id=s.task_id
    WHERE s.host_id=? AND s.lease_id=? AND s.status='starting' AND s.control IS NOT 'cancel'
      AND json_extract(s.input,'$.organizer_delivery')=? AND l.status='active'
      AND json_extract(t.data,'$.organizer')=1 AND t.status NOT IN ('done','cancelled'))
    AND NOT EXISTS (SELECT 1 FROM organizer_tokens WHERE lease_id=?)`
    : "";
  const result = await db
    .prepare(`INSERT INTO organizer_tokens(id,${direct ? "token_hash" : "redeem_code_hash"},lease_id,expires_at,created_at)
    SELECT ?,?,?,?,?${guard}`)
    .bind(
      id,
      await sha256Hex(secret),
      leaseId,
      expiresAt,
      createdAt,
      ...(runner ? [runner, leaseId, delivery, leaseId] : []),
    )
    .run();
  if (!result.meta.changes) throw new ApiError("forbidden", "担当の整理作業にだけ一度発行できます");
  return direct
    ? { id, token: secret, expires_at: expiresAt }
    : { id, redeem_code: secret, expires_at: expiresAt };
}

export async function redeemOrganizerToken(
  db: D1Database,
  code: string,
): Promise<{ token: string; expires_at: string }> {
  const token = randomSecret("qto_");
  const ts = now();
  // 引換は1回だけにするため、未引換・未取り消し・期限内の行だけを1文で書き換える
  const result = await db
    .prepare(
      `UPDATE organizer_tokens
       SET token_hash = ?, redeemed_at = ?
       WHERE redeem_code_hash = ? AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
    )
    .bind(await sha256Hex(token), ts, await sha256Hex(code), ts)
    .run();
  if (!result.meta.changes) {
    throw new ApiError("unauthorized", "引換コードが使えません");
  }
  const row = await db
    .prepare("SELECT expires_at FROM organizer_tokens WHERE token_hash = ?")
    .bind(await sha256Hex(token))
    .first<{ expires_at: string }>();
  if (!row) throw new ApiError("unauthorized", "引換コードが使えません");
  return { token, expires_at: row.expires_at };
}

export async function revokeOrganizerToken(
  db: D1Database,
  id: string,
  runner?: string,
): Promise<{ id: string; revoked_at: string }> {
  const scope = runner
    ? ` AND EXISTS(SELECT 1 FROM worker_starts s WHERE s.lease_id=organizer_tokens.lease_id
    AND s.host_id=? AND json_extract(s.input,'$.organizer_delivery') IS NOT NULL AND s.status IN ('starting','running','held'))`
    : "";
  const result = await db
    .prepare(
      `UPDATE organizer_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?${scope}`,
    )
    .bind(now(), id, ...(runner ? [runner] : []))
    .run();
  if (!result.meta.changes) throw notFound("organizer token");
  const row = await db
    .prepare("SELECT id, revoked_at FROM organizer_tokens WHERE id = ?")
    .bind(id)
    .first<{ id: string; revoked_at: string | null }>();
  if (!row?.revoked_at) throw notFound("organizer token");
  return { id: row.id, revoked_at: row.revoked_at };
}

// 期限切れ・取り消し済みは引けないため、認証で 401 になる
export function d1OrganizerTokenLookup(
  db: D1Database,
): (tokenHash: string) => Promise<OrganizerTokenPrincipal | null> {
  return async (tokenHash) => {
    const row = await db
      .prepare(
        "SELECT id, lease_id FROM organizer_tokens WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?",
      )
      .bind(tokenHash, now())
      .first<{ id: string; lease_id: string }>();
    if (!row) return null;
    return { kind: "organizer_token", id: row.id, lease_id: row.lease_id };
  };
}

const READ_PATHS = new Set([
  "/v1/artifacts",
  "/v1/memories",
  "/v1/memory-reviews",
  "/v1/utterances",
  "/v1/console/messages",
  "/v1/agenda",
]);

// 通す口は整理役の指示書が実際に叩くものだけに限る
export function organizerTokenAllows(method: string, path: string): boolean {
  if (method === "GET") {
    return READ_PATHS.has(path) || /^\/v1\/journal\/\d{4}-\d{2}-\d{2}$/.test(path);
  }
  if (method === "POST") {
    return (
      path === "/v1/memories" ||
      path === "/v1/memory-reviews" ||
      /^\/v1\/memories\/[^/]+\/supersede$/.test(path) ||
      /^\/v1\/memory-reviews\/[^/]+\/applied$/.test(path)
    );
  }
  if (method === "PATCH") return /^\/v1\/memories\/[^/]+$/.test(path);
  if (method === "PUT") return path === "/v1/artifacts";
  return false;
}

export function organizerTokenRoutes() {
  const app = new Hono<{ Bindings: Env; Variables: HubVariables }>();

  app.post("/organizer/tokens", async (c) => {
    const principal = c.get("principal");
    const runner =
      principal.kind === "connection_key" && principal.role === "runner"
        ? principal.device
        : undefined;
    if (principal.kind !== "hub_token" && !runner)
      throw new ApiError("forbidden", "管理者または担当の Runner だけが扱えます");
    const body = issueSchema.parse(await c.req.json().catch(() => null));
    const issued = await issueOrganizerToken(c.env.DB, body.lease_id, body.delivery, runner);
    c.header("Cache-Control", "no-store");
    return c.json(issued, 201);
  });

  app.post("/organizer/token", async (c) => {
    // 引換は Muse の鍵でだけ通す
    if (c.get("principal")?.kind !== "muse_key") {
      throw new ApiError("forbidden", "引換は Muse の鍵でだけできます");
    }
    const body = redeemSchema.parse(await c.req.json().catch(() => null));
    const redeemed = await redeemOrganizerToken(c.env.DB, body.code);
    c.header("Cache-Control", "no-store");
    return c.json(redeemed);
  });

  app.post("/organizer/tokens/:id/revoke", async (c) => {
    const principal = c.get("principal");
    const runner =
      principal.kind === "connection_key" && principal.role === "runner"
        ? principal.device
        : undefined;
    if (principal.kind !== "hub_token" && !runner)
      throw new ApiError("forbidden", "管理者または担当の Runner だけが扱えます");
    return c.json(await revokeOrganizerToken(c.env.DB, c.req.param("id"), runner));
  });

  return app;
}
