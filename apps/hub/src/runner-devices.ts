import { SLUG_RE } from "@quartetto/core/pure/ids";
import {
  RUNNER_HEALTH_TTL_MS,
  type RunnerDevice,
  type RunnerHealth,
  type RunnerPlan,
  WORKSPACE_CHECKS,
} from "@quartetto/core/pure/runner-setup";
import { workspaceFor } from "@quartetto/core/pure/workspace-path";
import { z } from "zod";
import { sha256Hex } from "./auth.js";
import type { ConnectionKey } from "./connection-keys.js";
import { notifyConsoleView } from "./console-inbox.js";
import { now, parseJson } from "./db/helpers.js";
import type { Env } from "./env.js";
import { ApiError, notFound } from "./errors.js";
import { runnerHosts } from "./runner-hosts.js";

export const deviceId = () => `dev_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
const keyHash = z.string().regex(/^[a-f0-9]{64}$/);
const change = z
  .object({
    host: z.string().regex(SLUG_RE),
    key_id: z.string().regex(/^dev_[a-f0-9]{16}$/),
    enabled: z.boolean(),
  })
  .strict();

export async function proposeRunner(env: Env, host: string, relay: string | null, body: unknown) {
  const { key_hash } = z.object({ key_hash: keyHash }).strict().parse(body);
  if (!relay) throw new ApiError("forbidden", "端末ごとに発行された中継の鍵が必要です");
  if (runnerHosts(env).includes(host))
    throw new ApiError("forbidden", "この端末は登録済みの Runner 鍵を使ってください");
  const result =
    await env.DB.prepare(`INSERT INTO runner_nodes(host_id,key_id,pending_hash,relay_key_id,checked_at)
    SELECT id,?,?,?,? FROM hosts WHERE id=? AND start='relay' AND enabled=1
    AND NOT EXISTS(SELECT 1 FROM connection_keys WHERE role='runner' AND device=hosts.id AND redeemed_at IS NOT NULL)
    ON CONFLICT(host_id) DO UPDATE SET checked_at=excluded.checked_at
    WHERE runner_nodes.pending_hash=excluded.pending_hash AND runner_nodes.relay_key_id IS excluded.relay_key_id`)
      .bind(deviceId(), key_hash, relay, now(), host)
      .run();
  if (!result.meta.changes)
    throw new ApiError("precondition_failed", "登録済みの端末または鍵と一致しません");
  return { pending: true };
}

type Row = {
  host_id: string;
  key_id: string | null;
  pending: number;
  revoked: number;
  enabled: number;
  checked_at: string | null;
  health: string | null;
};

export async function runnerDevices(env: Env): Promise<RunnerDevice[]> {
  const legacy = runnerHosts(env);
  const { results } =
    await env.DB.prepare(`SELECT h.id AS host_id,n.key_id,n.pending_hash IS NOT NULL AS pending,
    CASE WHEN n.pending_hash IS NOT NULL THEN n.relay_key_id IS NOT NULL AND r.id IS NULL ELSE k.id IS NULL END AS revoked,
    n.enabled,n.checked_at,n.health FROM hosts h LEFT JOIN runner_nodes n ON n.host_id=h.id
    LEFT JOIN connection_keys k ON k.id=n.key_id AND k.revoked_at IS NULL
    LEFT JOIN connection_keys r ON r.id=n.relay_key_id AND r.revoked_at IS NULL
    WHERE h.start='relay' ORDER BY h.sort_order,h.id`).all<Row>();
  return results.map((row): RunnerDevice => {
    const configured = legacy.includes(row.host_id);
    const health = row.health ? (JSON.parse(row.health) as RunnerHealth) : null;
    const status = (): RunnerDevice["state"] => {
      if (!row.key_id) return configured ? "legacy" : "uninstalled";
      if (row.revoked) return "revoked";
      if (!row.enabled && !row.pending) return "disabled";
      if (!row.checked_at) return "checking";
      if (Date.parse(row.checked_at) < Date.now() - RUNNER_HEALTH_TTL_MS) return "offline";
      if (row.pending) return "pending";
      if (!health) return "checking";
      return health.root === "ok" ? "ready" : "blocked";
    };
    return {
      host: row.host_id,
      key_id: row.key_id,
      enabled: row.key_id ? !!row.enabled && !row.revoked : configured,
      state: status(),
      checked_at: row.checked_at,
      health,
    };
  });
}

// 未承認の端末から届いたハッシュは承認画面で確認した鍵 ID に結び付ける。
export async function changeRunner(env: Env, input: unknown) {
  const { host, key_id, enabled } = change.parse(input);
  const db = env.DB;
  const ts = now();
  const writes: D1PreparedStatement[] = [];
  if (enabled)
    writes.push(
      db
        .prepare(`INSERT INTO connection_keys(id,role,device,key_hash,created_at,redeemed_at,invitation_expires_at)
    SELECT n.key_id,'runner',n.host_id,n.pending_hash,?,?,? FROM runner_nodes n
    JOIN hosts h ON h.id=n.host_id AND h.start='relay' AND h.enabled=1
    WHERE n.host_id=? AND n.key_id=? AND n.pending_hash IS NOT NULL AND n.checked_at>=?
      AND EXISTS(SELECT 1 FROM connection_keys r WHERE r.id=n.relay_key_id AND r.role='relay' AND r.device=n.host_id AND r.revoked_at IS NULL)`)
        .bind(ts, ts, ts, host, key_id, new Date(Date.now() - RUNNER_HEALTH_TTL_MS).toISOString()),
    );
  writes.push(
    db
      .prepare(`UPDATE runner_nodes SET enabled=?, pending_hash=NULL,relay_key_id=NULL,
    checked_at=CASE WHEN enabled=? THEN checked_at ELSE NULL END,
    health=CASE WHEN enabled=? THEN health ELSE NULL END
    WHERE host_id=? AND key_id=? AND EXISTS(SELECT 1 FROM connection_keys WHERE id=? AND role='runner' AND device=? AND revoked_at IS NULL)
      AND (?=0 OR EXISTS(SELECT 1 FROM hosts WHERE id=? AND enabled=1 AND start='relay'))
      AND (?=1 OR NOT EXISTS (SELECT 1 FROM worker_starts WHERE host_id=? AND status IN ('queued','starting','running','held')))`)
      .bind(
        +enabled,
        +enabled,
        +enabled,
        host,
        key_id,
        key_id,
        host,
        +enabled,
        host,
        +enabled,
        host,
      ),
  );
  const write = (await db.batch(writes)).at(-1);
  if (!write?.meta.changes)
    throw new ApiError(
      "precondition_failed",
      enabled
        ? "端末の接続と鍵を確認してから、もう一度お試しください"
        : "実行中のタスクと端末の接続を確認してください",
    );
  await notifyConsoleView(env);
  return { ok: true };
}

export async function runnerPlan(env: Env, key: ConnectionKey) {
  const db = env.DB;
  const host = key.device;
  if (key.role !== "runner") throw new ApiError("forbidden", "Runner 専用の鍵が必要です");
  if (
    runnerHosts(env).includes(host) &&
    !(await db.prepare("SELECT 1 FROM runner_nodes WHERE host_id=?").bind(host).first())
  ) {
    await db
      .prepare(`INSERT INTO runner_nodes(host_id,key_id,enabled)
      SELECT id,?,1 FROM hosts WHERE id=? AND start='relay' ON CONFLICT(host_id) DO NOTHING`)
      .bind(key.id, host)
      .run();
  }
  const row = await db
    .prepare(`SELECT n.enabled,n.revision,h.config FROM runner_nodes n
    JOIN hosts h ON h.id=n.host_id WHERE n.host_id=? AND n.key_id=? AND n.pending_hash IS NULL AND h.start='relay'`)
    .bind(host, key.id)
    .first<{ enabled: number; config: string; revision: number }>();
  if (!row) throw notFound("Runner");
  const config = parseJson<Record<string, unknown>>(row.config, {});
  const plan: RunnerPlan = { enabled: !!row.enabled, root: "", projects: {} };
  if (plan.enabled) {
    plan.root = typeof config.repo_root === "string" ? config.repo_root : "";
    const { results } = await db
      .prepare("SELECT id,config,repo FROM projects WHERE status!='archived' ORDER BY id")
      .all<{ id: string; config: string; repo: string | null }>();
    plan.repositories = [];
    for (const project of results) {
      const pc = parseJson<Record<string, unknown>>(project.config, {});
      const path = workspaceFor({ id: host, config }, { repo: project.repo, config: pc });
      if (path) {
        plan.projects[project.id] = path;
        if (project.repo) plan.repositories.push(project.id);
      } else if (!project.repo && !pc.local && plan.root) plan.projects[project.id] = plan.root;
    }
  }
  return {
    ...plan,
    revision: row.revision,
    version: await sha256Hex(JSON.stringify([row.revision, plan])),
  };
}

const amount = z.number().finite().nonnegative().max(1e12);
const machine = z
  .object({
    cores: z.number().int().positive().max(1024),
    load: amount,
    memory: z.object({ total_mb: amount, used_mb: amount }).strict(),
    swap: z.object({ total_mb: amount, used_mb: amount }).strict().nullable(),
    disk: z.object({ total_mb: amount, free_mb: amount }).strict().nullable(),
    heavy: z
      .array(
        z
          .object({
            workload: z.string().regex(SLUG_RE),
            folder: z.string().min(1).max(100).nullable(),
            memory_mb: amount,
            origin: z.enum(["ci", "ai", "local"]),
            minutes: amount.nullable(),
          })
          .strict(),
      )
      .max(30),
    unity_room: z.number().int().nonnegative().nullable(),
  })
  .strict();

const check = z
  .object({
    version: keyHash,
    health: z
      .object({
        root: z.enum(WORKSPACE_CHECKS),
        projects: z.record(z.enum(WORKSPACE_CHECKS)),
        work: z
          .record(
            z
              .object({
                branch: z.string().max(240).nullable(),
                changes: z.number().int().nonnegative(),
                unpushed: z.number().int().nonnegative(),
              })
              .strict(),
          )
          .optional(),
        muse: z.boolean(),
        machine: machine.optional(),
      })
      .strict(),
  })
  .strict();

export async function confirmRunner(env: Env, key: ConnectionKey, input: unknown) {
  const { version, health } = check.parse(input);
  const plan = await runnerPlan(env, key);
  if (
    !plan.enabled ||
    plan.version !== version ||
    Object.keys({ ...health.projects, ...health.work }).some(
      (id) => !Object.hasOwn(plan.projects, id),
    )
  )
    throw new ApiError("stale_base", "作業フォルダの設定が変わりました");
  const current = await env.DB.prepare(`SELECT checked_at,health FROM runner_nodes
    WHERE host_id=? AND key_id=? AND revision=? AND enabled=1 AND EXISTS(SELECT 1 FROM connection_keys WHERE id=? AND revoked_at IS NULL)`)
    .bind(key.device, key.id, plan.revision, key.id)
    .first<{ checked_at: string | null; health: string | null }>();
  if (!current) throw new ApiError("stale_base", "端末の設定が変わりました");
  // machine の数値だけが変わる報告は、鮮度の期限に余裕がある間は書かない
  const stripMachine = (value: unknown) => {
    const { machine: _machine, ...rest } = value as Record<string, unknown>;
    return JSON.stringify(rest);
  };
  const ageMs = current.checked_at
    ? Date.now() - Date.parse(current.checked_at)
    : Number.POSITIVE_INFINITY;
  if (
    ageMs >= 0 &&
    ageMs < 100_000 &&
    current.health &&
    stripMachine(parseJson(current.health, {})) === stripMachine(health)
  )
    return { ok: true };
  const update = await env.DB.prepare(`UPDATE runner_nodes SET checked_at=?,health=?
    WHERE host_id=? AND key_id=? AND revision=? AND enabled=1 AND EXISTS(SELECT 1 FROM connection_keys WHERE id=? AND revoked_at IS NULL)`)
    .bind(now(), JSON.stringify(health), key.device, key.id, plan.revision, key.id)
    .run();
  if (!update.meta.changes) throw new ApiError("stale_base", "端末の設定が変わりました");
  return { ok: true };
}
