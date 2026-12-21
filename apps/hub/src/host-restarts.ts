import { z } from "zod";
import { notifyConsoleView } from "./console-inbox.js";
import { now } from "./db/helpers.js";
import type { Env } from "./env.js";
import { ApiError } from "./errors.js";
import { authorizedRunners } from "./runner-hosts.js";

export const RESTART_TARGETS = ["runner", "muse"] as const;
// Runner の起動し直しと Muse のプロファイルの順番待ち (最長 2 分) を待っても戻らなければ失敗とする
export const RESTART_TIMEOUT_MS = 10 * 60_000;

interface Row {
  id: string;
  request_id: string;
  host_id: string;
  target: (typeof RESTART_TARGETS)[number];
  status: "pending" | "running" | "succeeded" | "failed";
  reason: string | null;
  result: string | null;
  created_at: string;
  updated_at: string;
}

const view = (row: Row) => ({
  request_id: row.request_id,
  host_id: row.host_id,
  target: row.target,
  status: row.status,
  reason: row.reason,
  result: row.result ? JSON.parse(row.result) : null,
  created_at: row.created_at,
  updated_at: row.updated_at,
});

export async function requestHostRestart(
  env: Env,
  client: string,
  owner: string,
  input: { request_id: string; host_id: string; target: Row["target"] },
) {
  const read = () =>
    env.DB.prepare("SELECT * FROM host_restarts WHERE client_id=? AND mcp_owner=? AND request_id=?")
      .bind(client, owner, input.request_id)
      .first<Row>();
  const existing = await read();
  if (existing) {
    if (existing.host_id !== input.host_id || existing.target !== input.target)
      throw new ApiError("already_exists", "同じ request_id で別の再起動が依頼されています");
    return view(existing);
  }
  if (!(await authorizedRunners(env)).includes(input.host_id))
    throw new ApiError("not_found", "Runner が登録された端末ではありません");
  const ts = now();
  // 同じ端末の同じ対象が未完了なら重ねない
  await env.DB.prepare(`INSERT INTO host_restarts(id,client_id,mcp_owner,request_id,host_id,target,status,created_at,updated_at)
    SELECT ?,?,?,?,?,?,'pending',?,? WHERE NOT EXISTS (SELECT 1 FROM host_restarts
      WHERE host_id=? AND target=? AND status IN ('pending','running'))`)
    .bind(
      `rst_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`,
      client,
      owner,
      input.request_id,
      input.host_id,
      input.target,
      ts,
      ts,
      input.host_id,
      input.target,
    )
    .run();
  const created = await read();
  if (!created)
    throw new ApiError("already_exists", "同じ端末の同じ対象の再起動がまだ終わっていません");
  await notifyConsoleView(env);
  return view(created);
}

/** Runner の poll に、次に行う再起動を添える。起動し直した Runner の poll は、その再起動の成功を表す */
export async function restartForPoll(env: Env, host: string, startedAt: string | undefined) {
  if (startedAt && Number.isFinite(Date.parse(startedAt))) {
    const done = await env.DB.prepare(`UPDATE host_restarts SET status='succeeded',updated_at=?
      WHERE host_id=? AND target='runner' AND status='running' AND updated_at<?`)
      .bind(now(), host, new Date(startedAt).toISOString())
      .run();
    if (done.meta.changes) await notifyConsoleView(env);
  }
  const next = await env.DB.prepare(
    "SELECT id,target FROM host_restarts WHERE host_id=? AND status='pending' ORDER BY created_at LIMIT 1",
  )
    .bind(host)
    .first<{ id: string; target: Row["target"] }>();
  return next ?? null;
}

export const restartReport = z
  .object({
    status: z.enum(["running", "succeeded", "failed"]),
    reason: z.string().max(500).optional(),
    result: z.record(z.unknown()).optional(),
  })
  .strict();

export async function reportHostRestart(
  env: Env,
  host: string,
  id: string,
  input: z.infer<typeof restartReport>,
) {
  // Runner の再起動の成功は、起動し直した Runner の poll でだけ記録する
  const from =
    input.status === "running"
      ? "status='pending'"
      : input.status === "succeeded"
        ? "status='running' AND target='muse'"
        : "status IN ('pending','running')";
  const updated =
    await env.DB.prepare(`UPDATE host_restarts SET status=?,reason=?,result=?,updated_at=?
    WHERE id=? AND host_id=? AND ${from}`)
      .bind(
        input.status,
        input.reason ?? null,
        input.result ? JSON.stringify(input.result) : null,
        now(),
        id,
        host,
      )
      .run();
  if (!updated.meta.changes) throw new ApiError("stale_base", "再起動の状態が変わりました");
  await notifyConsoleView(env);
  return { ok: true };
}

/** Runner が受け取らないまま、または起動し直したまま戻らない再起動を失敗にする */
export async function expireHostRestarts(env: Env, nowMs = Date.now()) {
  const cutoff = new Date(nowMs - RESTART_TIMEOUT_MS).toISOString();
  const expired = await env.DB.prepare(`UPDATE host_restarts SET status='failed',
    reason=CASE WHEN status='pending' THEN 'runner_absent'
      WHEN target='runner' THEN 'runner_not_back' ELSE 'timeout' END,updated_at=?
    WHERE status IN ('pending','running') AND updated_at<?`)
    .bind(new Date(nowMs).toISOString(), cutoff)
    .run();
  if (expired.meta.changes) await notifyConsoleView(env);
}
