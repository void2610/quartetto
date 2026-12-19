// API の入出力の zod スキーマ (6.8, LG-02)。Hub と mod はここから import する。
import { z } from "zod";
import {
  AGENT_KINDS,
  HOST_STARTS,
  PROVIDER_AUTH_ENVS,
  validProviderKeyFile,
} from "./pure/agents-hosts.js";
import { EVENT_TYPE_RE, LABEL_RE, SLUG_RE, TASK_STATUS_LABEL_RE } from "./pure/ids.js";
import { MEMORY_RULE_CONTENT_MAX } from "./pure/memory-review.js";
import { workerTextArtifact } from "./pure/report.js";

import { USAGE_FAILURES } from "./pure/usage.js";

export const slugSchema = z.string().regex(SLUG_RE);
export const labelSchema = z.string().regex(LABEL_RE);
export const labelsSchema = z.array(labelSchema);
export const jsonObjectSchema = z.record(z.string(), z.unknown());

// --- 登録系 (PUT) ---
/** リポジトリの形式 "owner/name" (PJ-01) */
export const REPO_RE = /^[^/\s]+\/[^/\s]+$/;
export const repoSchema = z.string().regex(REPO_RE);

/** PJ-04 (FIX-26): config.branch_policy の形。mode は pr / direct、base は既定のブランチ */
export const branchPolicySchema = z.object({
  mode: z.enum(["pr", "direct"]),
  base: z.string().min(1),
  /** direct で枝を名指ししないときの Worker の push 先。省略時は "base" */
  worker_push: z.enum(["base", "task"]).optional(),
});

/**
 * projects.config (PJ-04)。branch_policy と default_requires は必須で、Hub は補わない。
 * それ以外の鍵は自由な JSON のまま受ける
 */
export const projectConfigSchema = z
  .object({
    branch_policy: branchPolicySchema,
    /** lease の取得で requires を渡さないときに使う能力ラベル (L-02)。要らなければ [] を書く */
    default_requires: labelsSchema,
  })
  .passthrough();

/** PUT /projects/:id は行をまるごと置き換える。動きを変える項目はすべて必須 */
export const projectPutSchema = z.object({
  name: z.string().min(1),
  repo: z.string().nullable(),
  config: projectConfigSchema,
  status: z.enum(["active", "archived"]),
});

/** PJ-01: プロジェクトの新規登録。repo は必須で形式を満たすこと */
export const projectCreateSchema = z.object({
  name: z.string().min(1),
  repo: repoSchema,
  config: projectConfigSchema,
});

export const poolUsageSchema = z.object({
  windows: z.array(
    z.object({
      kind: z.string().min(1),
      percent_used: z.number().min(0),
      resets_at: z.string().nullable(),
      remaining: z.string().nullable().optional(),
    }),
  ),
  level: z.enum(["ok", "save", "stop"]),
  measured_at: z.string(),
  paused_by_usage: z.boolean().optional(),
});

/**
 * PUT /pools/:id。新しく作る pool では capacity・paused_until・description が要る (無しは null を書く。
 * Hub が POOL_CREATE_REQUIRED で確かめる)。usage は測った値なので、作るときに無ければ未計測 (null)。
 * 既にある pool では渡した項目だけを変える (使用量の報告が usage と usage_paused_until だけを書き、
 * 容量の設定を上書きしないため)
 */
export const poolPutSchema = z.object({
  capacity: z.number().int().min(1).nullable().optional(),
  paused_until: z.string().nullable().optional(),
  usage_paused_until: z.string().nullable().optional(),
  usage_failed_at: z.string().nullable().optional(),
  usage_failure: z.enum(USAGE_FAILURES).optional(),
  description: z.string().optional(),
  usage: poolUsageSchema.nullable().optional(),
});
export const POOL_CREATE_REQUIRED = ["capacity", "paused_until", "description"] as const;

/** PUT /agents/:id は行をまるごと置き換える (docs/design/agents-hosts.md) */
export const agentPutSchema = z.object({
  kind: z.enum(AGENT_KINDS),
  name: z.string().min(1),
  pool_id: slugSchema.nullable(),
  /** 台に要るもの。台の labels がすべて満たす台とだけ組める */
  needs: labelsSchema,
  abilities: labelsSchema,
  max_concurrency: z.number().int().min(1).nullable(),
  config: jsonObjectSchema,
  enabled: z.boolean(),
  sort_order: z.number().int(),
});

/**
 * PUT /providers/:id は行をまるごと置き換える。Claude API エージェントの下の API 提供先で、
 * つなぐ先・鍵のありか・モデル・枠・上限・使う／使わない・優先の順を持つ
 */
export const providerPutSchema = z.object({
  name: z.string().min(1),
  pool_id: slugSchema.nullable(),
  /** つなぐ先。null は Anthropic 本体 */
  base_url: z.string().min(1).nullable(),
  auth_env: z.enum(PROVIDER_AUTH_ENVS),
  /** 鍵のファイルの名前 (値は持たない) */
  api_key_file: z.string().refine(validProviderKeyFile),
  /** base_url がある行では必須。null は work_kind の別名で決まる */
  model: z.string().min(1).nullable(),
  max_concurrency: z.number().int().min(1).nullable(),
  enabled: z.boolean(),
  sort_order: z.number().int(),
});

/** PUT /hosts/:id は行をまるごと置き換える。labels は台の報告が書くので、人が書く項目だけを受ける */
export const hostPutSchema = z.object({
  name: z.string().min(1),
  start: z.enum(HOST_STARTS),
  max_concurrency: z.number().int().min(1).nullable(),
  one_lease_per_project: z.boolean(),
  /** 外から入るエージェント (Muse) に許す使い方。許していなければ null */
  access_policy: z.string().nullable(),
  config: jsonObjectSchema,
  enabled: z.boolean(),
  sort_order: z.number().int(),
});

/** POST /relay/:host/report。台の中継のエージェントが、調べた OS と入っている物を送る */
export const hostReportSchema = z.object({
  labels: labelsSchema,
  tools: z.record(z.string(), z.array(z.string())),
});

// --- Task (6.8)。状態は自由なラベルで、形式だけを検証する (H-09) ---
export const taskStatusLabelSchema = z.string().regex(TASK_STATUS_LABEL_RE);

export const taskCreateSchema = z.object({
  project_id: slugSchema.nullable().optional(),
  parent_id: z
    .string()
    .regex(/^tsk_[0-9a-f]{16}$/)
    .nullable()
    .optional(),
  title: z.string().min(1),
  status: taskStatusLabelSchema.optional(),
  notes: z.string().optional(),
  data: jsonObjectSchema.optional(),
});

export const taskPatchSchema = z.object({
  title: z.string().min(1).optional(),
  status: taskStatusLabelSchema.optional(),
  notes: z.string().optional(),
  data: jsonObjectSchema.optional(),
  parent_id: z
    .string()
    .regex(/^tsk_[0-9a-f]{16}$/)
    .nullable()
    .optional(),
  project_id: slugSchema.nullable().optional(),
  // 取り消すタスクに開いた PR があるときの扱い。その場で決めさせ、PR だけを開いたまま残さない
  pr_action: z.object({ action: z.enum(["close", "keep"]), reason: z.string().min(1) }).optional(),
});

// --- 人間の言った症状。Console の発言なら Hub が原文を写し、ほかの出どころは words と source を渡す ---
export const taskSymptomCreateSchema = z
  .object({
    message_id: z
      .string()
      .regex(/^con_[0-9a-f]{16}$/)
      .optional(),
    words: z.string().min(1).optional(),
    source: z.string().min(1).optional(),
    scene: z.string().min(1).optional(),
  })
  .strict()
  .refine((v) => (v.message_id === undefined) !== (v.words === undefined), {
    message: "message_id か words のどちらか一方を渡す",
  })
  .refine((v) => v.words === undefined || v.source !== undefined, {
    message: "words を渡すときは出どころ (source) も渡す",
  });

export const taskSymptomDropSchema = z.object({ reason: z.string().min(1) }).strict();

// --- 受け取り。開いた症状のすべてに、見た画像と場面のコマと判定を付ける ---
export const taskAcceptanceSchema = z
  .object({
    lease_id: z
      .string()
      .regex(/^lse_[0-9a-f]{16}$/)
      .optional(),
    checks: z
      .array(
        z
          .object({
            symptom_id: z.string().regex(/^sym_[0-9a-f]{16}$/),
            verdict: z.enum(["fixed", "remains"]),
            images: z.array(z.string().min(1)).min(1),
            frames: z.string().min(1),
            note: z.string().min(1).optional(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

// 実行環境が決める作業場所、CI 結果、人間の許可を入力から受け取らない。
export const guardCommandSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("shell"), command: z.string().trim().min(1) }).strict(),
  z.object({ type: z.literal("write"), path: z.string().min(1), content: z.string() }).strict(),
  z.object({ type: z.literal("edit"), path: z.string().min(1), content: z.string() }).strict(),
  z
    .object({ type: z.literal("create_pr"), owner: z.string().min(1), repo: z.string().min(1) })
    .strict(),
  z
    .object({
      type: z.literal("merge_pr"),
      owner: z.string().min(1),
      repo: z.string().min(1),
      number: z.number().int().positive(),
    })
    .strict(),
]);

// --- Lease (6.5, 6.6) ---
export const workerBriefSchema = z
  .object({
    goal: z.string().trim().min(1).max(8000),
    acceptance: z.array(z.string().trim().min(1).max(1000)).max(20),
    constraints: z.array(z.string().max(4000)).max(100).optional(),
    extra: z.string().max(64000).optional(),
    branch: z.string().min(1).max(1024).optional(),
    work_kind: z.enum(["code", "research", "docs"]).optional(),
    model: z.string().max(200).optional(),
    claude_reason: z.string().max(2000).optional(),
    from_lease_id: z
      .string()
      .regex(/^lse_[0-9a-f]{16}$/)
      .optional(),
  })
  .strict();

export const leaseCreateSchema = z.object({
  project_id: slugSchema,
  task_id: z
    .string()
    .regex(/^tsk_[0-9a-f]{16}$/)
    .nullable()
    .optional(),
  requires: labelsSchema.optional(),
  parallel: z.boolean().optional(),
  exclude_pool_id: slugSchema.optional(),
  /** エージェントの行。省くと候補の並び順に試す */
  agent_id: slugSchema.optional(),
  /** API 提供先の行 (Claude API のとき)。省くと使うになっている提供先を優先の順に試す */
  provider_id: slugSchema.optional(),
  /** 台の決まっていないエージェント (Muse) がどの台で動くか。agent_id と一緒に渡す */
  host_id: slugSchema.optional(),
});

export const workerDispatchSchema = leaseCreateSchema
  .extend({
    task_id: leaseCreateSchema.shape.task_id.unwrap().unwrap(),
    monitor_owner: z.string().trim().min(1).max(200).optional(),
    start: workerBriefSchema,
  })
  .strict();

export const leasePatchSchema = z.object({
  external_ref_patch: jsonObjectSchema.optional(),
  task_id: z
    .string()
    .regex(/^tsk_[0-9a-f]{16}$/)
    .nullable()
    .optional(),
  /** Runner が報告した作業の要約 */
  activity_text: z
    .string()
    .max(240)
    .refine((v) => [...v].length <= 120)
    .nullable()
    .optional(),
  /** Worker が最後に動いた時刻 (ISO 8601) */
  last_activity_at: z.string().nullable().optional(),
});

export const leaseReleaseSchema = z.object({
  cancel_pending: z.boolean().optional(),
  reason: z.string().optional(),
});

// --- Event (6.8)。task_id / lease_id の両方 NULL は全体のイベント ---
export const eventCreateSchema = z.object({
  type: z.string().regex(EVENT_TYPE_RE),
  payload: jsonObjectSchema.optional(),
  task_id: z
    .string()
    .regex(/^tsk_[0-9a-f]{16}$/)
    .nullable()
    .optional(),
  lease_id: z
    .string()
    .regex(/^lse_[0-9a-f]{16}$/)
    .nullable()
    .optional(),
});

// --- Artifact ---
export const artifactPutSchema = z.object({
  kind: z.string().min(1),
  ref: z.string().min(1),
  state: z.string().nullable().optional(),
  data: jsonObjectSchema.optional(),
  task_id: z
    .string()
    .regex(/^tsk_[0-9a-f]{16}$/)
    .nullable()
    .optional(),
  lease_id: z
    .string()
    .regex(/^lse_[0-9a-f]{16}$/)
    .nullable()
    .optional(),
});

// --- デプロイの記録 ---
// git を持つ側が、デプロイした版 (sha) と、その版に含まれる待ちコミット (includes) を渡す。
// Hub は git を持たないので、含むかどうかはここで判定しない
export const deploymentRecordSchema = z.object({
  surface: z.enum(["hub", "console"]),
  sha: z.string().regex(/^[0-9a-f]{7,64}$/i),
  includes: z.array(z.string().regex(/^[0-9a-f]{7,64}$/i)).max(500),
});

// --- Utterance ---
export const utteranceCreateSchema = z.object({
  session_id: z.string().min(1),
  text: z.string(),
  /** Console の発言から入れたときの元の発言 (console_messages の id) */
  console_message_id: z.string().min(1).optional(),
});

export const utterancePatchSchema = z.object({
  classification: z.enum(["decision", "preference", "correction", "instruction", "other"]),
});

// --- Memory ---
export const memorySourceKindSchema = z.enum(["human", "system", "external"]);
export type MemorySourceKind = z.infer<typeof memorySourceKindSchema>;
const memoryCreateBase = z.object({
  scope: z.string().min(1),
  kind: z.enum(["decision", "preference", "fact", "lesson"]),
  content: z.string().min(1).max(1000),
  source: z.string().min(1),
  source_kind: memorySourceKindSchema,
  utterance_id: z
    .string()
    .regex(/^utt_[0-9a-f]{16}$/)
    .nullable()
    .optional(),
  quote: z.string().nullable().optional(),
});
const memoryRuleLength = (m: { kind: string; content: string }) =>
  m.kind === "fact" || m.content.length <= MEMORY_RULE_CONTENT_MAX;
const memoryRuleLengthIssue = {
  path: ["content"],
  message: `教訓・決定・好みは、何をする・しないを${MEMORY_RULE_CONTENT_MAX}字までの1行で書く。経緯・日付・発言は書かない（発言は quote へ）`,
};
/** 記憶を変えた理由。置き換え済み・消した古い行に残す */
const memoryChangeReasonSchema = z.string().min(1).max(200).nullable().optional();

export const memoryCreateSchema = memoryCreateBase.refine(memoryRuleLength, memoryRuleLengthIssue);

export const memorySupersedeSchema = memoryCreateBase
  .extend({ reason: memoryChangeReasonSchema })
  .refine(memoryRuleLength, memoryRuleLengthIssue);

export const memoryPatchSchema = z.object({
  status: z.enum(["deleted", "superseded"]),
  reason: memoryChangeReasonSchema,
});

// --- 記憶の見直し (docs/design/memory-review.md) ---
const memoryIdSchema = z.string().regex(/^mem_[0-9a-f]{16}$/);

export const memoryReviewCreateSchema = z.object({
  kind: z.enum(["conflict", "overlap", "empty", "stale"]),
  scope: z.string().min(1),
  title: z.string().min(1).max(200),
  why: z.string().min(1).max(500),
  memory_ids: z.array(memoryIdSchema).min(1).max(20),
  proposal: z.string().min(1).max(1000).nullable().optional(),
});

export const memoryReviewAnswerSchema = z.object({
  choice: z.string().min(1),
  instruction: z.string().max(2000).nullable().optional(),
  selected_ids: z.array(memoryIdSchema).max(20).nullable().optional(),
});

export const memoryInstructionSchema = z.object({
  text: z.string().min(1).max(2000),
});

export const attachmentInputSchema = z.object({
  mime: z.string().min(1),
  data_base64: z.string().min(1),
});

// --- Agenda ---
export const agendaCreateSchema = z
  .object({
    kind: z.enum(["question_to_human", "waiting_on", "followup", "rule_candidate"]),
    content: z.string().min(1),
    ref: z.string().nullable().optional(),
    due_at: z.string().nullable().optional(),
    /** CN-07: question_to_human の選択肢 (JSON 配列で agenda.options に保存する) */
    options: z.array(z.string().min(1)).optional(),
    /** Conductor からの画像: 最大4枚まで (大きさは Hub が実バイトで判定する) */
    attachments: z.array(attachmentInputSchema).max(4).optional(),
  })
  // CN-29: question_to_human は選択肢が2〜4個要る
  .superRefine((input, ctx) => {
    if (input.kind !== "question_to_human") return;
    if (!input.options || input.options.length < 2) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["options"],
        message: "question_to_human には選択肢が2個以上要る",
      });
    } else if (input.options.length > 4) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["options"],
        message: "question_to_human の選択肢は4個まで",
      });
    }
  });

// --- Console の伝言 (CN-06, CN-07)。検証の本体は pure/console.ts と形を揃える ---
export const consoleMessageActionSchema = z.enum([
  "answer",
  "go",
  "stop",
  "check",
  "retry",
  "note",
]);

export const consoleMessageCreateSchema = z
  .object({
    action: consoleMessageActionSchema,
    ref: z.string().min(1).nullable().optional(),
    text: z.string().nullable().optional(),
    // CN-26: 画像の添付は最大4枚まで (大きさは Hub が実バイトで判定する)
    attachments: z.array(attachmentInputSchema).max(4).optional(),
  })
  .superRefine((input, ctx) => {
    if (
      input.action === "answer" ||
      input.action === "go" ||
      input.action === "stop" ||
      input.action === "check" ||
      input.action === "retry"
    ) {
      if (!input.ref) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["ref"],
          message: "この action には ref が要る",
        });
      }
    }
    if (input.action === "answer") {
      if (!input.text) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["text"],
          message: "この action には text が要る",
        });
      }
    }
    // CN-26: note は画像だけでも送れる
    if (input.action === "note" && !input.text && !(input.attachments?.length ?? 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["text"],
        message: "この action には text が要る",
      });
    }
  });

/** CN-13: Conductor の返事。pure/console.ts の validateConsoleReplyCreate と形を揃える */
export const consoleReplyCreateSchema = z.object({
  text: z.string().min(1),
  in_reply_to: z
    .string()
    .regex(/^con_[0-9a-f]{16}$/)
    .nullable()
    .optional(),
  turn_id: z.string().min(1).nullable().optional(),
  attachments: z.array(attachmentInputSchema).max(4).optional(),
});

/** CN-16: chat からの発言 (source: "chat")。pure の validateConsoleChatMessageCreate と揃える */
export const consoleChatMessageCreateSchema = z.object({
  source: z.literal("chat"),
  text: z.string().min(1),
  action: consoleMessageActionSchema.optional(),
  ref: z.string().min(1).nullable().optional(),
});

/** CN-15: Conductor の様子の更新。pure の validateConductorStateUpdate と揃える */
export const conductorStateUpdateSchema = z.object({
  state: z.enum(["working", "idle"]),
  session_id: z.string().min(1).nullable().optional(),
  turn_started_at: z.string().min(1).nullable().optional(),
  turn_completed_at: z.string().min(1).nullable().optional(),
  heartbeat_at: z.string().min(1).nullable().optional(),
  usage_limit_until: z.string().min(1).nullable().optional(),
});

export const agendaPatchSchema = z.object({
  status: z.enum(["open", "done", "dropped"]),
  /** 人間の訂正 (rule_candidate) を done にするときの、仕組みの直しのコミットの URL か直すタスクの id。人間の発言の followup では、その発言への先の一言でない答えの返事の id */
  fix: z.string().min(1).optional(),
  /** 人間の訂正を仕組みにせず dropped にするときの理由 */
  reason: z.string().min(1).optional(),
});

// --- Journal ---
export const journalPutSchema = z.object({
  summary: z.string(),
  refs: z.array(z.string()).optional(),
  /** 読んだときの updated_at。その日の journal が既にあるときは要る */
  base_updated_at: z.string().optional(),
});

// --- qt-report (8.1)。pure/report.ts と同じ形を保つ (5.2) ---
export const qtReportSchema = z.object({
  lease_id: z.string().regex(/^lse_[0-9a-f]{16}$/),
  task_id: z.string().regex(/^tsk_[0-9a-f]{16}$/),
  status: z.enum(["done", "blocked", "needs_input"]),
  summary: z.string().min(1),
  pr: z.string().nullable(),
  branch: z.string().nullable(),
  questions: z.array(z.string()).default([]),
  artifacts: z.array(z.object({ kind: z.string().min(1), ref: z.string().min(1) })).default([]),
  text_artifact: z
    .string()
    .refine((value) => workerTextArtifact(value) !== null)
    .optional(),
});
