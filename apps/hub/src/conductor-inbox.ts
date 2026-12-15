import { generateId } from "@quartetto/core";
import type { InboxItem } from "@quartetto/core/pure/conductor-inbox";
import { DEFAULT_RUNNER_KIND } from "@quartetto/core/pure/worker-profile";
import { canInterruptRunner } from "@quartetto/core/pure/worker-target";
import { z } from "zod";
import {
  acquireOwner,
  isMonitor,
  isReader,
  ownerAt,
  ownerSchema,
  staleOwner,
} from "./conductor-monitor.js";
import { getConsoleMessage } from "./console-conversation.js";
import { now } from "./db/helpers.js";
import { ApiError, notFound } from "./errors.js";

const positive = z.number().int().positive().safe();
export const receiveSchema = ownerSchema.extend({ after: positive.optional() });
export const receiptSchema = ownerSchema.extend({
  receipts: z
    .array(
      z.object({ seq: positive, outcome: z.enum(["delivered", "failed", "dismissed"]) }).strict(),
    )
    .min(1)
    .max(200),
});
export const acceptSchema = ownerSchema.extend({
  reply: z.string().trim().min(1).max(50000).optional(),
  note: z.string().trim().min(1).max(10000).optional(),
  interrupt: z
    .object({
      request_id: z.string().min(1).max(96),
      lease_id: z.string().min(1).max(96),
      version: z.number().int().nonnegative().safe(),
    })
    .strict()
    .optional(),
});

export async function acceptMessage(
  db: D1Database,
  id: string,
  input: z.infer<typeof acceptSchema>,
) {
  const message = await getConsoleMessage(db, id);
  if (!message || message.source !== "console") throw notFound("console_message");
  if (message.picked_at) return { accepted: false };
  const checked = message.action === "check";
  const automated = checked || message.action === "stop";
  if (automated !== !!input.reply || automated !== !!input.note)
    throw new ApiError("validation_failed", "現状確認と一時停止には応答と確認結果が必要です");
  const ts = now();
  let pending = `id=? AND picked_at IS NULL AND source='console' AND ${isMonitor}`;
  const identity = ownerAt(input.owner);
  const params = [id, ...identity];
  const interrupt = input.interrupt;
  if (interrupt) {
    if (message.action !== "stop" || !message.ref)
      throw new ApiError("validation_failed", "一時停止の発言が必要です");
    const target = await db
      .prepare(`SELECT COALESCE(json_extract(s.input,'$.kind'),?) AS kind,s.status,s.control
      FROM worker_starts s JOIN leases l ON l.id=s.lease_id
      WHERE s.request_id=? AND s.lease_id=? AND s.task_id=? AND s.version=?
      AND l.status='active' AND l.acquired_at<=?`)
      .bind(
        DEFAULT_RUNNER_KIND,
        interrupt.request_id,
        interrupt.lease_id,
        message.ref,
        interrupt.version,
        message.created_at,
      )
      .first<{ kind: string; status: string; control: string | null }>();
    if (!target || !canInterruptRunner(target)) return { accepted: false };
    pending += ` AND EXISTS(SELECT 1 FROM worker_starts s JOIN leases l ON l.id=s.lease_id
      WHERE s.request_id=? AND s.version=? AND l.status='active')`;
    params.push(interrupt.request_id, interrupt.version);
  }
  const replyId = generateId("reply");
  const body = JSON.stringify({ message, note: input.note });
  const batch = [
    db
      .prepare(`INSERT INTO conductor_inbox(slot,message_id,body,created_at)
    SELECT 'console:'||id,id,?,? FROM console_messages WHERE ${pending}`)
      .bind(body, ts, ...params),
  ];
  if (input.reply)
    batch.push(
      db
        .prepare(`INSERT INTO console_replies(id,text,in_reply_to,created_at,finalized_at)
    SELECT ?,?,id,?,? FROM console_messages WHERE ${pending}`)
        .bind(replyId, input.reply, ts, ts, ...params),
    );
  batch.push(
    db
      .prepare(`UPDATE console_messages SET picked_at=?,delivered_at=CASE WHEN action='check' THEN ? ELSE delivered_at END
    WHERE ${pending}`)
      .bind(ts, ts, ...params),
  );
  // 同じ発言を再取得しても、今回の返信が確定したときだけ Runner に停止を依頼する。
  if (interrupt)
    batch.push(
      db
        .prepare(`UPDATE worker_starts SET control='interrupt',version=version+1,updated_at=?
        WHERE request_id=? AND version=? AND EXISTS(
          SELECT 1 FROM console_replies WHERE id=? AND in_reply_to=?)`)
        .bind(ts, interrupt.request_id, interrupt.version, replyId, id),
    );
  const result = await db.batch(batch);
  if (
    !result.at(-1)?.meta.changes &&
    !(await db
      .prepare(`SELECT 1 WHERE ${isMonitor}`)
      .bind(...identity)
      .first())
  )
    throw staleOwner();
  return { accepted: !!result.at(-1)?.meta.changes };
}

export async function receiveNotices(db: D1Database, input: z.infer<typeof receiveSchema>) {
  const { owner, after = 0 } = input;
  const identity = ownerAt(owner);
  // 空でも担当の残り時間を返す。ツールのたびに同じ担当の期限を書き直さない。
  const [, rows] = await db.batch<Record<string, unknown>>([
    acquireOwner(db, "reader", ...identity),
    db
      .prepare(`SELECT o.expires_at-? AS ttl,i.seq,i.message_id,i.body
      FROM conductor_owners o LEFT JOIN conductor_inbox i ON i.seq>?
      WHERE o.role='reader' AND o.owner=? AND o.expires_at>?
      ORDER BY i.seq LIMIT 51`)
      .bind(identity[1], after, ...identity),
  ]);
  const current = rows?.results[0];
  if (!current) throw staleOwner();
  const items: InboxItem[] = rows.results
    .slice(0, 50)
    .filter((row) => row.seq !== null)
    .map((row) => {
      const seq = Number(row.seq);
      const body = JSON.parse(String(row.body));
      return row.message_id ? { seq, ...body } : { seq, notice: body };
    });
  return { items, more: rows.results.length > 50, remaining_seconds: Number(current.ttl) };
}

export async function acknowledge(db: D1Database, input: z.infer<typeof receiptSchema>) {
  const { owner, receipts } = input;
  const identity = ownerAt(owner);
  const byResult = (result: string) =>
    JSON.stringify(receipts.filter((r) => r.outcome === result).map((r) => r.seq));
  const ids =
    "SELECT message_id FROM conductor_inbox WHERE seq IN (SELECT value FROM json_each(?))";
  const ts = now();
  const [reader, delivered, failed, removed] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT 1 WHERE ${isReader}`).bind(...identity),
    db
      .prepare(`UPDATE console_messages SET delivered_at=COALESCE(delivered_at,?),delivery_failed_at=NULL
      WHERE id IN (${ids}) AND ${isReader}`)
      .bind(ts, byResult("delivered"), ...identity),
    db
      .prepare(`UPDATE console_messages SET delivery_failed_at=COALESCE(delivery_failed_at,?)
      WHERE delivered_at IS NULL AND id IN (${ids}) AND ${isReader}`)
      .bind(ts, byResult("failed"), ...identity),
    db
      .prepare(`DELETE FROM conductor_inbox WHERE seq IN (SELECT value FROM json_each(?))
      AND (message_id IS NULL OR message_id IN (SELECT id FROM console_messages WHERE id=conductor_inbox.message_id
      AND (delivered_at IS NOT NULL OR delivery_failed_at IS NOT NULL))) AND ${isReader}`)
      .bind(JSON.stringify(receipts.map((r) => r.seq)), ...identity),
  ]);
  if (!reader?.results.length) throw staleOwner();
  return {
    acknowledged: removed?.meta.changes ?? 0,
    changed: !!(delivered?.meta.changes || failed?.meta.changes),
  };
}
