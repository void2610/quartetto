import {
  type ClaimedInstruction,
  DELIVERY_TIMEOUT_MS,
  INSTRUCTION_HISTORY_LIMIT,
  INSTRUCTION_MAX_CHARS,
  type InstructionInput,
  type WorkerInstruction,
  instructionTiming,
} from "@quartetto/core/pure/worker-instruction";
import { z } from "zod";
import { now, parseJson } from "./db/helpers.js";
import { ApiError, notFound } from "./errors.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/);
export const instructionBody = z
  .object({
    request_id: id,
    task_id: id,
    text: z.string().trim().min(1).max(INSTRUCTION_MAX_CHARS),
  })
  .strict();
const submission = instructionBody.extend({ lease_id: id });
export const receiver = z.object({ task_id: id, runner_request_id: id.optional() }).strict();
export const claimBody = receiver.extend({
  turn_ended: z.boolean(),
  request_id: id.optional(),
  revision: z.number().int().nonnegative().optional(),
});
export const resultBody = receiver
  .extend({
    delivery_id: z.string().uuid(),
    state: z.enum(["sending", "delivered", "failed", "unknown"]),
    detail: z.string().max(300).optional(),
    timing: z.literal("after_turn").optional(),
  })
  .refine(({ timing, state }) => timing === undefined || state === "delivered");
export const sealBody = receiver.extend({
  revision: z.number().int().nonnegative(),
  cancel: z.boolean().optional(),
});
const fields = "request_id,task_id,lease_id,text,timing,state,detail,created_at,updated_at";
const open = `l.status='active' AND l.instruction_closed=0 AND t.project_id=l.project_id AND t.status NOT IN ('done','cancelled')
  AND json_extract(l.external_ref,'$.organizer') IS NOT 1 AND json_extract(t.data,'$.organizer') IS NOT 1`;
const mismatch = () => new ApiError("stale_base", "指示の宛先か作業の状態が変わっています");

export async function instructionsFor(
  db: D1Database,
  filter: { task_id: string } | { lease_id: string },
) {
  const task = "task_id" in filter;
  const { results } = await db
    .prepare(
      `SELECT ${fields} FROM worker_instructions WHERE ${task ? "task_id" : "lease_id"}=? ORDER BY seq DESC LIMIT ${INSTRUCTION_HISTORY_LIMIT}`,
    )
    .bind(task ? filter.task_id : filter.lease_id)
    .all<WorkerInstruction>();
  return results;
}

function instructionTarget(db: D1Database, leaseId: string, taskId: string) {
  return db
    .prepare(
      "SELECT a.kind,h.start,l.external_ref FROM leases l JOIN agents a ON a.id=l.agent_id LEFT JOIN hosts h ON h.id=l.host_id WHERE l.id=? AND l.task_id=?",
    )
    .bind(leaseId, taskId)
    .first<{ kind: string; start: string | null; external_ref: string | null }>();
}

// 依頼が起動の報告より先に届いたときも、実際に開いている入力経路を優先する。
export async function retimeInstructions(
  db: D1Database,
  leaseId: string,
  taskId: string | null,
  before: string | null,
  after: string,
  ts: string,
) {
  if (!taskId || before === after) return [];
  const previous = parseJson<Record<string, unknown>>(before, {});
  const current = parseJson<Record<string, unknown>>(after, {});
  const target = await instructionTarget(db, leaseId, taskId);
  if (!target) return [];
  const timing = instructionTiming(target.kind, target.start ?? undefined, current);
  if (!timing || timing === instructionTiming(target.kind, target.start ?? undefined, previous))
    return [];
  return [
    db
      .prepare(`UPDATE worker_instructions SET timing=?,updated_at=?
   WHERE lease_id=? AND task_id=? AND state='queued' AND timing<>?
   AND EXISTS (SELECT 1 FROM leases WHERE id=? AND status='active' AND task_id=? AND external_ref=?)`)
      .bind(timing, ts, leaseId, taskId, timing, leaseId, taskId, after),
  ];
}

export async function enqueueInstruction(
  db: D1Database,
  input: InstructionInput,
  fence?: { run: string; version: number; project: string },
) {
  const parsed = submission.safeParse(input);
  if (!parsed.success)
    throw new ApiError("validation_failed", "指示の宛先と本文を確認してください");
  const { request_id, task_id, lease_id, text } = parsed.data;
  const existing = async () => {
    const row = await db
      .prepare(`SELECT ${fields} FROM worker_instructions WHERE request_id=?`)
      .bind(request_id)
      .first<WorkerInstruction>();
    if (row && (row.task_id !== task_id || row.lease_id !== lease_id || row.text !== text))
      throw new ApiError("already_exists", "同じ指示 ID で別の作業や本文を指定できません");
    return row;
  };
  const prior = await existing();
  if (prior) return prior;
  // 登録と起動報告が重なったら、確定した入力方法を読み直して同じ指示を登録する。
  for (let attempt = 0; attempt < 2; attempt++) {
    const agent = await instructionTarget(db, lease_id, task_id);
    if (!agent) throw notFound("lease");
    const timing = instructionTiming(
      agent.kind,
      agent.start ?? undefined,
      parseJson(agent.external_ref, null),
    );
    if (!timing)
      throw new ApiError("validation_failed", "追加指示に対応するアダプターがありません");
    const ts = now();
    const check = fence
      ? ` AND t.project_id=? AND EXISTS (
          SELECT 1 FROM worker_starts s JOIN projects p ON p.id=t.project_id AND p.status='active'
          WHERE s.request_id=? AND s.lease_id=l.id AND s.task_id=t.id AND s.version=?
          AND json_extract(l.external_ref,'$.runner_request_id')=s.request_id
          AND s.status NOT IN ('finished','failed') AND s.control IS NOT 'cancel' AND s.control IS NOT 'close')`
      : "";
    const row = await db
      .prepare(`INSERT INTO worker_instructions(request_id,task_id,lease_id,text,timing,state,created_at,updated_at)
    SELECT ?,t.id,l.id,?,?,'queued',?,? FROM leases l JOIN tasks t ON l.task_id=t.id
    WHERE l.id=? AND t.id=? AND l.external_ref IS ? AND ${open}${check}
    ON CONFLICT(request_id) DO NOTHING RETURNING ${fields}`)
      .bind(
        request_id,
        text,
        timing,
        ts,
        ts,
        lease_id,
        task_id,
        agent.external_ref,
        ...(fence ? [fence.project, fence.run, fence.version] : []),
      )
      .first<WorkerInstruction>();
    const stored = row ?? (await existing());
    if (stored) return stored;
  }
  throw mismatch();
}

export async function claimInstruction(
  db: D1Database,
  leaseId: string,
  input: z.infer<typeof claimBody>,
) {
  const ts = now();
  const cutoff = new Date(Date.parse(ts) - DELIVERY_TIMEOUT_MS).toISOString();
  const delivery = crypto.randomUUID();
  // 送信後の切断は再試行すると二重に適用される。期限を超えたら未確認にして次の指示に進む。
  const [, claimed] = await db.batch([
    db
      .prepare(`UPDATE worker_instructions SET state='unknown',detail='送信結果を確認できませんでした',updated_at=?
      WHERE lease_id=? AND task_id=? AND state='sending' AND receipt_pending=0 AND updated_at<=?`)
      .bind(ts, leaseId, input.task_id, cutoff),
    db
      .prepare(`UPDATE worker_instructions SET state='sending',delivery_id=?,updated_at=?
      WHERE seq=(SELECT seq FROM worker_instructions WHERE lease_id=? AND state IN ('queued','sending') AND receipt_pending=0 ORDER BY seq LIMIT 1)
      AND state='queued' AND task_id=? AND (timing='midway' OR ?=1) AND (? IS NULL OR request_id=?)
      AND EXISTS (SELECT 1 FROM leases l JOIN tasks t ON l.task_id=t.id WHERE l.id=? AND t.id=?
        AND (? IS NULL OR l.instruction_revision=?) AND ${open}) RETURNING ${fields},delivery_id`)
      .bind(
        delivery,
        ts,
        leaseId,
        input.task_id,
        input.turn_ended ? 1 : 0,
        input.request_id ?? null,
        input.request_id ?? null,
        leaseId,
        input.task_id,
        input.revision ?? null,
        input.revision ?? null,
      ),
  ]);
  return (claimed?.results[0] as unknown as ClaimedInstruction | undefined) ?? null;
}

export async function pendingReceiptIds(db: D1Database, leaseId: string, taskId: string) {
  const rows = await db
    .prepare(`SELECT delivery_id FROM worker_instructions
    WHERE lease_id=? AND task_id=? AND receipt_pending=1 AND state='sending' ORDER BY seq LIMIT 32`)
    .bind(leaseId, taskId)
    .all<{ delivery_id: string }>();
  return rows.results.map((row) => row.delivery_id);
}

export async function recordDelivery(
  db: D1Database,
  leaseId: string,
  input: z.infer<typeof resultBody>,
) {
  const keys = [leaseId, input.task_id, input.delivery_id];
  const row = await db
    .prepare(`UPDATE worker_instructions SET state=?,detail=?,receipt_pending=?,timing=COALESCE(?,timing),updated_at=?
    WHERE lease_id=? AND task_id=? AND delivery_id=? AND state='sending' RETURNING ${fields}`)
    .bind(
      input.state,
      input.detail ?? null,
      input.state === "sending" ? 1 : 0,
      input.timing ?? null,
      now(),
      ...keys,
    )
    .first<WorkerInstruction>();
  if (row) return row;
  const prior = await db
    .prepare(
      `SELECT ${fields} FROM worker_instructions WHERE lease_id=? AND task_id=? AND delivery_id=?`,
    )
    .bind(...keys)
    .first<WorkerInstruction>();
  if (prior?.state !== input.state) throw mismatch();
  return prior;
}

export async function sealInstructions(
  db: D1Database,
  leaseId: string,
  input: z.infer<typeof sealBody>,
) {
  // 終了の照会と後片付けの間に受けた指示を取りこぼさない。
  const result = await db
    .prepare(`UPDATE leases SET instruction_closed=1,updated_at=? WHERE id=? AND task_id=? AND status='active'
    AND ((instruction_revision=? AND instruction_pending=0) OR ?=1)`)
    .bind(now(), leaseId, input.task_id, input.revision, input.cancel ? 1 : 0)
    .run();
  if (!result.meta.changes)
    throw new ApiError("stale_base", "追加指示が届いています。Worker の状態を確認してください");
  return { ok: true };
}
