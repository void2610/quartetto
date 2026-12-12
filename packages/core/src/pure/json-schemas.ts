// ツール入力の JSON Schema と、手書きの検証関数 (5.2, LG-02)。
// 外部依存なし (MR-02)。形は schemas.ts の zod スキーマと揃える。
// mod は Hub ツールの入力スキーマとしてこれを使う (7.4)。

export interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: readonly string[];
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  additionalProperties?: boolean | JsonSchema;
}

const slug: JsonSchema = { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,62}$" };
const label: JsonSchema = { type: "string", pattern: "^[a-z0-9][a-z0-9._-]*(:[a-z0-9._-]+)*$" };
const labels: JsonSchema = { type: "array", items: label };
const jsonObject: JsonSchema = { type: "object", additionalProperties: true };
const taskId: JsonSchema = { type: "string", pattern: "^tsk_[0-9a-f]{16}$" };

function obj(properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema {
  return { type: "object", properties, required, additionalProperties: false };
}

export const toolInputSchemas = {
  projectPut: obj(
    {
      name: { type: "string", minLength: 1 },
      repo: { type: ["string", "null"] },
      config: {
        type: "object",
        properties: {
          branch_policy: obj(
            {
              mode: { type: "string", enum: ["pr", "direct"] },
              base: { type: "string", minLength: 1 },
              worker_push: { type: "string", enum: ["base", "task"] },
            },
            ["mode", "base"],
          ),
          default_requires: labels,
        },
        required: ["branch_policy", "default_requires"],
        additionalProperties: true,
      },
      status: { type: "string", enum: ["active", "archived"] },
    },
    ["name", "repo", "config", "status"],
  ),
  poolPut: obj(
    {
      capacity: { type: ["integer", "null"] },
      paused_until: { type: ["string", "null"] },
      description: { type: "string" },
      usage: { type: ["object", "null"], additionalProperties: true },
    },
    ["capacity", "paused_until", "description"],
  ),
  executorPut: obj(
    {
      kind: { type: "string", minLength: 1 },
      name: { type: "string", minLength: 1 },
      pool_id: { type: ["string", "null"], pattern: slug.pattern },
      capabilities: labels,
      max_concurrency: { type: ["integer", "null"], minimum: 1 },
      config: jsonObject,
      enabled: { type: "boolean" },
      sort_order: { type: "integer" },
      agent_id: { type: ["string", "null"], pattern: slug.pattern },
    },
    [
      "kind",
      "name",
      "pool_id",
      "capabilities",
      "max_concurrency",
      "config",
      "enabled",
      "sort_order",
    ],
  ),
  agentPut: obj(
    {
      kind: { type: "string", minLength: 1 },
      name: { type: "string", minLength: 1 },
      pool_id: { type: ["string", "null"], pattern: slug.pattern },
      needs: labels,
      abilities: labels,
      max_concurrency: { type: ["integer", "null"], minimum: 1 },
      config: jsonObject,
      enabled: { type: "boolean" },
      sort_order: { type: "integer" },
    },
    [
      "kind",
      "name",
      "pool_id",
      "needs",
      "abilities",
      "max_concurrency",
      "config",
      "enabled",
      "sort_order",
    ],
  ),
  hostPut: obj(
    {
      name: { type: "string", minLength: 1 },
      start: { type: "string", enum: ["relay", "container"] },
      max_concurrency: { type: ["integer", "null"], minimum: 1 },
      one_lease_per_project: { type: "boolean" },
      access_policy: { type: ["string", "null"] },
      config: jsonObject,
      enabled: { type: "boolean" },
      sort_order: { type: "integer" },
    },
    [
      "name",
      "start",
      "max_concurrency",
      "one_lease_per_project",
      "access_policy",
      "config",
      "enabled",
      "sort_order",
    ],
  ),
  providerPut: obj(
    {
      name: { type: "string", minLength: 1 },
      pool_id: { type: ["string", "null"], pattern: slug.pattern },
      base_url: { type: ["string", "null"] },
      auth_env: { type: "string", enum: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] },
      api_key_file: { type: "string", minLength: 1 },
      model: { type: ["string", "null"] },
      max_concurrency: { type: ["integer", "null"], minimum: 1 },
      enabled: { type: "boolean" },
      sort_order: { type: "integer" },
    },
    [
      "name",
      "pool_id",
      "base_url",
      "auth_env",
      "api_key_file",
      "model",
      "max_concurrency",
      "enabled",
      "sort_order",
    ],
  ),
  taskCreate: obj(
    {
      project_id: slug,
      parent_id: taskId,
      title: { type: "string", minLength: 1 },
      status: { type: "string", pattern: "^[a-z][a-z0-9_-]{0,31}$" },
      notes: { type: "string" },
      data: jsonObject,
    },
    ["title"],
  ),
  taskPatch: obj({
    title: { type: "string", minLength: 1 },
    status: { type: "string", pattern: "^[a-z][a-z0-9_-]{0,31}$" },
    notes: { type: "string" },
    data: jsonObject,
    parent_id: taskId,
    project_id: slug,
    pr_action: obj(
      {
        action: { type: "string", enum: ["close", "keep"] },
        reason: { type: "string", minLength: 1 },
      },
      ["action", "reason"],
    ),
  }),
  leaseCreate: obj(
    {
      project_id: slug,
      task_id: taskId,
      requires: labels,
      agent_id: slug,
      provider_id: slug,
      executor_id: slug,
      host_id: slug,
    },
    ["project_id"],
  ),
  eventCreate: obj(
    {
      type: { type: "string", pattern: "^[a-z][a-z0-9_.-]*$" },
      payload: jsonObject,
      task_id: taskId,
      lease_id: { type: "string", pattern: "^lse_[0-9a-f]{16}$" },
    },
    ["type"],
  ),
  artifactPut: obj(
    {
      kind: { type: "string", minLength: 1 },
      ref: { type: "string", minLength: 1 },
      state: { type: "string" },
      data: jsonObject,
      task_id: taskId,
      lease_id: { type: "string", pattern: "^lse_[0-9a-f]{16}$" },
    },
    ["kind", "ref"],
  ),
  utteranceCreate: obj(
    {
      session_id: { type: "string", minLength: 1 },
      text: { type: "string" },
      console_message_id: { type: "string", minLength: 1 },
    },
    ["session_id", "text"],
  ),
  memoryCreate: obj(
    {
      scope: { type: "string", minLength: 1 },
      kind: { type: "string", enum: ["decision", "preference", "fact", "lesson"] },
      content: { type: "string", minLength: 1, maxLength: 1000 },
      source: { type: "string", minLength: 1 },
      source_kind: { type: "string", enum: ["human", "system", "external"] },
      utterance_id: { type: "string", pattern: "^utt_[0-9a-f]{16}$" },
      quote: { type: "string" },
    },
    ["scope", "kind", "content", "source", "source_kind"],
  ),
  agendaCreate: obj(
    {
      kind: {
        type: "string",
        enum: ["question_to_human", "waiting_on", "followup", "rule_candidate"],
      },
      content: { type: "string", minLength: 1 },
      ref: { type: "string" },
      due_at: { type: "string" },
      options: { type: "array", items: { type: "string", minLength: 1 } },
      attachments: {
        type: "array",
        items: {
          type: "object",
          properties: {
            mime: { type: "string", minLength: 1 },
            data_base64: { type: "string", minLength: 1 },
          },
          required: ["mime", "data_base64"],
        },
      },
      image_paths: { type: "array", items: { type: "string", minLength: 1 } },
    },
    ["kind", "content"],
  ),
  consoleMessageCreate: obj(
    {
      action: { type: "string", enum: ["answer", "go", "stop", "check", "retry", "note"] },
      ref: { type: "string", minLength: 1 },
      text: { type: "string" },
    },
    ["action"],
  ),
  journalPut: obj(
    {
      summary: { type: "string" },
      refs: { type: "array", items: { type: "string" } },
      base_updated_at: { type: "string" },
    },
    ["summary"],
  ),
} as const satisfies Record<string, JsonSchema>;

export type ToolInputName = keyof typeof toolInputSchemas;

/** JSON Schema の部分集合に対する手書き検証。問題があれば理由の配列を返す */
export function validateJsonSchema(schema: JsonSchema, value: unknown, path = "$"): string[] {
  if (Array.isArray(schema.type)) {
    const attempts = schema.type.map((t) =>
      validateJsonSchema({ ...schema, type: t }, value, path),
    );
    return attempts.some((errs) => errs.length === 0) ? [] : (attempts[0] ?? []);
  }
  if (schema.type === "null") {
    return value === null ? [] : [`${path}: null でなければならない`];
  }
  const errors: string[] = [];
  if (schema.enum && !(schema.enum as readonly unknown[]).includes(value)) {
    errors.push(`${path}: ${JSON.stringify(schema.enum)} のいずれかでなければならない`);
    return errors;
  }
  switch (schema.type) {
    case "string": {
      if (typeof value !== "string") {
        errors.push(`${path}: 文字列でなければならない`);
        break;
      }
      if (schema.minLength !== undefined && value.length < schema.minLength) {
        errors.push(`${path}: ${schema.minLength} 文字以上でなければならない`);
      }
      if (schema.maxLength !== undefined && value.length > schema.maxLength) {
        errors.push(`${path}: ${schema.maxLength} 文字以内でなければならない`);
      }
      if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
        errors.push(`${path}: 形式が違う`);
      }
      break;
    }
    case "integer": {
      if (typeof value !== "number" || !Number.isInteger(value)) {
        errors.push(`${path}: 整数でなければならない`);
        break;
      }
      if (schema.minimum !== undefined && value < schema.minimum) {
        errors.push(`${path}: ${schema.minimum} 以上でなければならない`);
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        errors.push(`${path}: ${schema.maximum} 以下でなければならない`);
      }
      break;
    }
    case "boolean": {
      if (typeof value !== "boolean") errors.push(`${path}: 真偽値でなければならない`);
      break;
    }
    case "array": {
      if (!Array.isArray(value)) {
        errors.push(`${path}: 配列でなければならない`);
        break;
      }
      if (schema.items) {
        value.forEach((item, i) => {
          errors.push(...validateJsonSchema(schema.items as JsonSchema, item, `${path}[${i}]`));
        });
      }
      break;
    }
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        errors.push(`${path}: オブジェクトでなければならない`);
        break;
      }
      const record = value as Record<string, unknown>;
      for (const key of schema.required ?? []) {
        if (!(key in record)) errors.push(`${path}.${key}: 必須`);
      }
      const props = schema.properties ?? {};
      for (const [key, val] of Object.entries(record)) {
        const propSchema = props[key];
        if (propSchema) {
          errors.push(...validateJsonSchema(propSchema, val, `${path}.${key}`));
        } else if (schema.additionalProperties === false) {
          errors.push(`${path}.${key}: 未知の項目`);
        } else if (typeof schema.additionalProperties === "object") {
          errors.push(...validateJsonSchema(schema.additionalProperties, val, `${path}.${key}`));
        }
      }
      break;
    }
    default:
      break;
  }
  return errors;
}
