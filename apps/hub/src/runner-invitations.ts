import { CONNECTION_INVITATION_TTL_MS, connectionUrl } from "@quartetto/core/pure/connection";
import { SLUG_RE } from "@quartetto/core/pure/ids";
import { repositoryName } from "@quartetto/core/pure/operations";
import type { RunnerInvitation } from "@quartetto/core/pure/runner-setup";
import { workspacePath } from "@quartetto/core/pure/workspace-path";
import { z } from "zod";
import { sha256Hex } from "./auth.js";
import { findDevice, isDeviceToken } from "./connection-keys.js";
import { notifyConsoleView } from "./console-inbox.js";
import { now } from "./db/helpers.js";
import type { Env } from "./env.js";
import { ApiError } from "./errors.js";
import { deviceId } from "./runner-devices.js";

export function distribution(env: Env) {
  if (!env.RUNNER_BUNDLE || !env.RUNNER_HUB_URL || !env.RUNNER_REPOSITORY)
    throw new ApiError(
      "precondition_failed",
      "端末用のインストーラーを含めて Hub を配信してください",
    );
  return {
    hub_url: connectionUrl(env.RUNNER_HUB_URL),
    repository: repositoryName(env.RUNNER_REPOSITORY),
    assets: env.RUNNER_BUNDLE,
  };
}

export async function inviteRunner(env: Env, host: string): Promise<RunnerInvitation> {
  const { hub_url } = distribution(env);
  if (!SLUG_RE.test(host))
    throw new ApiError("validation_failed", "端末名には半角小文字、数字、ハイフンを使ってください");
  const code = crypto.randomUUID().replaceAll("-", "");
  const expires_at = new Date(Date.now() + CONNECTION_INVITATION_TTL_MS).toISOString();
  const row = await env.DB.prepare(`INSERT INTO runner_invitations(host_id,code_hash,expires_at)
    SELECT ?,?,? WHERE NOT EXISTS(SELECT 1 FROM hosts WHERE id=?)
    ON CONFLICT(host_id) DO UPDATE SET code_hash=excluded.code_hash,expires_at=excluded.expires_at`)
    .bind(host, await sha256Hex(code), expires_at, host)
    .run();
  if (!row.meta.changes) throw new ApiError("already_exists", "登録済みの端末名です");
  return { host, code, expires_at, hub_url };
}

function invalid() {
  return new ApiError("unauthorized", "参加コードが無効、使用済み、または期限切れです");
}

async function checkCode(db: D1Database, code: string) {
  if (!/^[0-9a-f]{32}$/.test(code)) throw invalid();
  const hash = await sha256Hex(code);
  const row = await db
    .prepare("SELECT host_id FROM runner_invitations WHERE code_hash=? AND expires_at>?")
    .bind(hash, now())
    .first<{ host_id: string }>();
  if (!row) throw invalid();
  return { host: row.host_id, hash };
}

export async function runnerBundle(env: Env, token: string) {
  const { assets, repository } = distribution(env);
  let host: string;
  let existing = false;
  if (isDeviceToken(token)) {
    const key = await findDevice(env.DB, await sha256Hex(token));
    if (!key || !["relay", "runner"].includes(key.role)) throw invalid();
    host = key.device;
    existing = true;
  } else {
    host = (await checkCode(env.DB, token)).host;
  }
  const busy =
    existing &&
    !!(await env.DB.prepare(
      "SELECT 1 FROM worker_starts WHERE host_id=? AND status IN ('queued','starting','running','held') LIMIT 1",
    )
      .bind(host)
      .first());
  const res = await assets.fetch("https://runner.invalid/client.json");
  if (!res.ok) throw new ApiError("internal", "インストーラーを読み込めません");
  return { host, repository, existing, busy, files: await res.json() };
}

const key = z.string().regex(/^[a-f0-9]{64}$/);
const registration = z
  .object({
    host: z.string().regex(SLUG_RE),
    platform: z.enum(["darwin", "linux"]),
    root: z.string().refine((path) => workspacePath(path) === path),
    relay_hash: key,
    runner_hash: key,
  })
  .strict()
  .refine((input) => input.relay_hash !== input.runner_hash);

export async function registerRunner(env: Env, code: string, body: unknown) {
  const db = env.DB;
  const { host, hash } = await checkCode(db, code);
  const input = registration.parse(body);
  if (host !== input.host) throw invalid();
  const ts = now();
  const keyId = deviceId();
  const config = { ssh_host: host, platform: input.platform, repo_root: input.root };
  // 引き換えが競合しても、登録済みの端末に別の鍵を足さない。
  const ticket = "FROM runner_invitations WHERE host_id=? AND code_hash=? AND expires_at>?";
  const insertKey = (role: string, id: string, value: string) =>
    db
      .prepare(`INSERT INTO connection_keys
    (id,role,device,key_hash,created_at,redeemed_at,invitation_expires_at)
    SELECT ?,?,host_id,?,?,?,? ${ticket}`)
      .bind(id, role, value, ts, ts, ts, host, hash, ts);
  const result = await db.batch([
    db
      .prepare(`INSERT INTO hosts (id,name,start,labels,max_concurrency,one_lease_per_project,config,enabled,sort_order,created_at,updated_at)
      SELECT host_id,host_id,'relay','[]',1,1,?,1,COALESCE((SELECT MAX(sort_order) FROM hosts),0)+10,?,? ${ticket}`)
      .bind(JSON.stringify(config), ts, ts, host, hash, ts),
    insertKey("relay", deviceId(), input.relay_hash),
    insertKey("runner", keyId, input.runner_hash),
    db
      .prepare(`INSERT INTO runner_nodes(host_id,key_id,enabled) SELECT host_id,?,1 ${ticket}`)
      .bind(keyId, host, hash, ts),
    db.prepare("DELETE FROM runner_invitations WHERE host_id=? AND code_hash=?").bind(host, hash),
  ]);
  if (!result[0]?.meta.changes) throw invalid();
  await notifyConsoleView(env);
  return { host };
}
