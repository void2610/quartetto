import type { MonitorCheckpoint, PrimaryWait } from "@quartetto/core/pure/conductor-inbox";
import { z } from "zod";
import { now } from "./db/helpers.js";
import { ApiError } from "./errors.js";

export const ownerSchema = z.object({ owner: z.string().trim().min(1).max(200) }).strict();
const seq = z.number().int().nonnegative().safe();
const notice = z.object({
  kind: z.string().min(1),
  ref: z.string(),
  action: z.string(),
  category: z.enum(["attention", "info"]),
  text: z.string(),
  firstAt: seq,
  lastAt: seq,
  count: seq.min(1),
  replaceRef: z.boolean().optional(),
  recheck: z
    .object({
      check: z.string(),
      refs: z.array(z.string()),
      state: z.string().optional(),
      reportKey: z.string().optional(),
      approvalKey: z.string().optional(),
    })
    .strict()
    .optional(),
});
export const checkpointSchema = ownerSchema.extend({
  version: seq,
  cursor: seq,
  snapshot: z.record(z.unknown()),
  notices: z.array(notice),
  resolved: z.array(z.object({ task_id: z.string(), since: seq }).strict()),
});

export const OWNER_TTL_SECONDS = 90;

// 同じバッチの途中で期限をまたいでも、通知とカーソルは同じ時点の担当で確定する。
export function ownerAt(owner: string) {
  return [owner, Math.floor(Date.now() / 1000)] as const;
}
export const isMonitor =
  "EXISTS(SELECT 1 FROM conductor_owners WHERE role='monitor' AND owner=? AND expires_at>?)";
export const isReader =
  "EXISTS(SELECT 1 FROM conductor_owners WHERE role='reader' AND owner=? AND expires_at>?)";
export function staleOwner() {
  return new ApiError("stale_base", "処理の担当または保存済みの版が変わりました");
}

type Role = "monitor" | "reader";
export function acquireOwner(db: D1Database, role: Role, owner: string, at: number) {
  return db
    .prepare(`INSERT INTO conductor_owners(role,owner,expires_at) VALUES (?,?,?)
    ON CONFLICT(role) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at
    WHERE expires_at<=? OR (owner=excluded.owner AND (role='monitor' OR expires_at<=excluded.expires_at-30))`)
    .bind(role, owner, at + OWNER_TTL_SECONDS, at);
}

export async function readCheckpoint(db: D1Database, owner: string): Promise<MonitorCheckpoint> {
  const params = ownerAt(owner);
  const [claim, checkpoint, waits] = await db.batch<Record<string, unknown>>([
    acquireOwner(db, "monitor", ...params),
    db
      .prepare(`SELECT version,cursor,snapshot FROM conductor_monitor WHERE id=1 AND ${isMonitor}`)
      .bind(...params),
    db.prepare(`SELECT * FROM conductor_primary_waits WHERE ${isMonitor}`).bind(...params),
  ]);
  const row = checkpoint?.results[0];
  if (!claim?.meta.changes || !row) throw staleOwner();
  const pending: Record<string, PrimaryWait> = {};
  for (const item of waits?.results ?? []) {
    pending[String(item.task_id)] = {
      projectId: String(item.project_id),
      since: Number(item.since),
      ...(typeof item.requirements === "string" ? { requires: item.requirements } : {}),
    };
  }
  return {
    version: Number(row.version),
    cursor: Number(row.cursor),
    snapshot: JSON.parse(String(row.snapshot)),
    waits: pending,
  };
}

export async function rememberWait(
  db: D1Database,
  task: string,
  project: string,
  requirements?: string[],
) {
  await db
    .prepare(`INSERT INTO conductor_primary_waits(task_id,project_id,requirements,since)
    VALUES (?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET project_id=excluded.project_id,
    requirements=excluded.requirements,since=MAX(since+1,excluded.since)`)
    .bind(task, project, requirements?.join(",") ?? null, Date.now())
    .run();
}

export async function saveCheckpoint(db: D1Database, input: z.infer<typeof checkpointSchema>) {
  const { version, cursor, owner, notices, snapshot, resolved } = input;
  const guard = `id=1 AND version=? AND cursor<=? AND ?<=MAX(cursor,COALESCE((SELECT MAX(seq) FROM events),0)) AND ${isMonitor}`;
  const params = [version, cursor, cursor, ...ownerAt(owner)];
  const current = `EXISTS(SELECT 1 FROM conductor_monitor WHERE ${guard})`;
  const statements: D1PreparedStatement[] = [];
  if (notices.length) {
    const entries = notices.map((n) => ({
      slot: JSON.stringify([n.kind, n.ref, n.replaceRef ? null : n.action]),
      notice: n,
    }));
    statements.push(
      db
        .prepare(`INSERT OR REPLACE INTO conductor_inbox(slot,body,created_at)
      SELECT json_extract(value,'$.slot'),json_extract(value,'$.notice'),?
      FROM json_each(?) WHERE ${current}`)
        .bind(now(), JSON.stringify(entries), ...params),
    );
  }
  if (resolved.length) {
    statements.push(
      db
        .prepare(`DELETE FROM conductor_primary_waits WHERE (task_id,since) IN
      (SELECT json_extract(value,'$.task_id'),json_extract(value,'$.since') FROM json_each(?))
      AND ${current}`)
        .bind(JSON.stringify(resolved), ...params),
    );
  }
  // カーソルだけが先に進むと、再起動後に未通知の出来事を取り出せない。
  statements.push(
    db
      .prepare(`UPDATE conductor_monitor SET cursor=?,snapshot=?,version=version+1 WHERE ${guard}`)
      .bind(cursor, JSON.stringify(snapshot), ...params),
  );
  const result = await db.batch(statements);
  if (!result.at(-1)?.meta.changes) throw staleOwner();
  return { version: version + 1 };
}
