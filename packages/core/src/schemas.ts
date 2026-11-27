// API の入出力の zod スキーマ (6.8, LG-02)。Hub と mod はここから import する。
import { z } from "zod";
import { EVENT_TYPE_RE, LABEL_RE, SLUG_RE } from "./pure/ids.js";
import { RUN_STATUSES } from "./run-state.js";
import { TASK_STATUSES } from "./task-state.js";

export const slugSchema = z.string().regex(SLUG_RE);
export const labelSchema = z.string().regex(LABEL_RE);
export const labelsSchema = z.array(labelSchema);
export const jsonObjectSchema = z.record(z.string(), z.unknown());

// --- 登録系 (PUT) ---
export const projectPutSchema = z.object({
  name: z.string().min(1),
  repo: z.string().nullable().optional(),
  config: jsonObjectSchema.optional(),
});

export const poolPutSchema = z.object({
  capacity: z.number().int().min(1),
  description: z.string().optional(),
});

export const executorPutSchema = z.object({
  kind: z.string().min(1),
  name: z.string().min(1),
  pool_id: slugSchema.nullable().optional(),
  capabilities: labelsSchema.optional(),
  max_concurrency: z.number().int().min(1).optional(),
  config: jsonObjectSchema.optional(),
  enabled: z.boolean().optional(),
});

// --- Task ---
export const taskCreateSchema = z.object({
  project_id: slugSchema,
  title: z.string().min(1),
  brief: z.string().optional(),
  requires: labelsSchema.optional(),
  priority: z.number().int().min(0).max(9).optional(),
});

export const taskPatchSchema = z.object({
  title: z.string().min(1).optional(),
  brief: z.string().optional(),
  requires: labelsSchema.optional(),
  priority: z.number().int().min(0).max(9).optional(),
  status: z.enum(TASK_STATUSES).optional(),
});

// --- Run ---
export const runCreateSchema = z.object({
  task_id: z.string().regex(/^tsk_[0-9a-f]{16}$/),
  executor_id: slugSchema,
  external_ref: jsonObjectSchema.optional(),
});

export const runTransitionSchema = z.object({
  to: z.enum(RUN_STATUSES),
  from: z.enum(RUN_STATUSES).optional(),
  reason: z.string().optional(),
  external_ref_patch: jsonObjectSchema.optional(),
});

export const runEventCreateSchema = z.object({
  type: z.string().regex(EVENT_TYPE_RE),
  payload: jsonObjectSchema.optional(),
});

export const globalEventCreateSchema = runEventCreateSchema;

// --- Artifact ---
export const artifactPutSchema = z.object({
  kind: z.string().min(1),
  ref: z.string().min(1),
  state: z.string().nullable().optional(),
  data: jsonObjectSchema.optional(),
});

// --- Utterance ---
export const utteranceCreateSchema = z.object({
  session_id: z.string().min(1),
  text: z.string(),
});

export const utterancePatchSchema = z.object({
  classification: z.enum(["decision", "preference", "correction", "instruction", "other"]),
});

// --- Memory ---
export const memoryCreateSchema = z.object({
  scope: z.string().min(1),
  kind: z.enum(["decision", "preference", "fact"]),
  content: z.string().min(1),
  source: z.string().min(1),
  utterance_id: z
    .string()
    .regex(/^utt_[0-9a-f]{16}$/)
    .nullable()
    .optional(),
  quote: z.string().nullable().optional(),
});

export const memoryPatchSchema = z.object({
  status: z.literal("deleted"),
});

// --- Agenda ---
export const agendaCreateSchema = z.object({
  kind: z.enum(["question_to_human", "waiting_on", "followup", "rule_candidate"]),
  content: z.string().min(1),
  ref: z.string().nullable().optional(),
  due_at: z.string().nullable().optional(),
});

export const agendaPatchSchema = z.object({
  status: z.enum(["open", "done", "dropped"]),
});

// --- Journal ---
export const journalPutSchema = z.object({
  summary: z.string(),
  refs: z.array(z.string()).optional(),
});

// --- qt-report (8.1)。pure/report.ts と同じ形を保つ (5.2) ---
export const qtReportSchema = z.object({
  run_id: z.string().regex(/^run_[0-9a-f]{16}$/),
  task_id: z.string().regex(/^tsk_[0-9a-f]{16}$/),
  status: z.enum(["done", "blocked", "needs_input"]),
  summary: z.string().min(1),
  pr: z.string().nullable(),
  branch: z.string().nullable(),
  questions: z.array(z.string()).default([]),
  artifacts: z.array(z.object({ kind: z.string().min(1), ref: z.string().min(1) })).default([]),
});
