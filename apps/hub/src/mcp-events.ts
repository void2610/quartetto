import { SLUG_RE } from "@quartetto/core/pure/ids";
import { z } from "zod";
import { equalHex, sha256Hex } from "./auth.js";
import { addEvent } from "./db/helpers.js";
import type { Env } from "./env.js";
import { ApiError, notFound } from "./errors.js";
import { callConsoleTool, consoleTools } from "./mcp-console-tools.js";
import {
  callbackSecret,
  callbackTarget,
  configuredWebhookOrigins,
  decryptCallbackSecret,
  encryptCallbackSecret,
  signedCallback,
  verifyCallback,
} from "./mcp-event-transport.js";
import {
  type McpPrincipal,
  authenticateMcpBearer,
  mcpOAuthChallenge,
  mcpOAuthVerify,
  mcpOwners,
  mcpStartGrants,
} from "./mcp-oauth.js";
import {
  isReviewReadTool,
  mcpArtifactFields,
  readReviewMetadata,
  reviewReadTools,
} from "./mcp-review-tools.js";
import { callRunTool, runToolDefinitions, runToolNames } from "./mcp-run-tools.js";
import { isTaskMetadataTool, readTaskMetadata, taskMetadataTools } from "./mcp-task-tools.js";
import { verifyTaskCreationReceipt } from "./mcp-task-write-tools.js";
import { isTaskWriteTool, taskWriteTools, writeTaskMetadata } from "./mcp-task-write-tools.js";
import { externalStartStatus, submitExternalStart } from "./routes/starts.js";
import { workerBranch } from "./worker-branch.js";

const maxTtl = 24 * 60 * 60_000;
const maxLoopTtl = 7 * maxTtl;
const verificationTtl = 30 * 60_000;
// 一時的な失敗の再送上限と同じ回数だけ届け先が無い応答が続いたら、購読を止める
const maxDeliveryAttempts = 6;
const idPattern = /^[a-zA-Z0-9_-]{1,96}$/;
const id = z.string().regex(idPattern);
const events = [
  "task.stalled",
  "task.completed",
  "worker.status",
  "worker.needs_input",
  "instruction.status",
  "loop",
] as const;
const workerStatuses = [
  "starting",
  "running",
  "held",
  "needs_input",
  "usage_limited",
  "finished",
  "failed",
] as const;
const instructionStatuses = ["delivered", "failed", "unknown"] as const;
const descriptions: Record<EventName, string> = {
  "task.stalled": "The owning Runner confirmed a sustained period without progress on a task.",
  "task.completed": "The Quartetto Hub moved a task into its done state.",
  "worker.status": "A worker start request changed its persisted lifecycle status.",
  "worker.needs_input": "The owning Runner reported that input is needed to continue a task.",
  "instruction.status": "A worker instruction reached a terminal delivery status.",
  loop: "A recurring Quartetto timer fired for this subscription.",
};
type EventName = (typeof events)[number];
// Keep the existing D1 event key; only the public MCP event name changes.
type StoredEventName = Exclude<EventName, "loop"> | "loop.tick";
const intervalMinutes = z.number().int().min(1).max(1440);
const subscriptionArguments = z
  .object({
    project_id: id.optional(),
    interval_minutes: intervalMinutes.optional(),
  })
  .strict();

const subscribe = z
  .object({
    name: z.enum(events),
    arguments: subscriptionArguments,
    delivery: z
      .object({
        mode: z.literal("webhook"),
        url: z.string().max(2048),
        secret: z.string().max(128),
      })
      .strict(),
    cursor: z.null().optional(),
    ttlMs: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullish(),
    _meta: z.record(z.unknown()).optional(),
  })
  .strict();

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: object,
  ) {
    super(message);
  }
}

const projectSchema = {
  type: "object",
  properties: { project_id: { type: "string", description: "Quartetto project ID." } },
  required: ["project_id"],
  additionalProperties: false,
};

function definitions() {
  return events.map((name) => {
    const loop = name === "loop";
    const stalled = name === "task.stalled";
    const lifecycle = name.startsWith("worker.") || name === "instruction.status";
    const instruction = name === "instruction.status";
    const statuses = instruction
      ? instructionStatuses
      : name === "worker.needs_input"
        ? ["needs_input"]
        : workerStatuses;
    return {
      name,
      description: descriptions[name],
      delivery: ["webhook"],
      inputSchema: loop
        ? {
            type: "object",
            properties: { interval_minutes: { type: "integer", minimum: 1, maximum: 1440 } },
            required: ["interval_minutes"],
            additionalProperties: false,
          }
        : projectSchema,
      payloadSchema: {
        type: "object",
        properties: {
          ...(loop
            ? { scheduled_for: { type: "string", format: "date-time" } }
            : { project_id: { type: "string" }, task_id: { type: "string" } }),
          ...(stalled || lifecycle ? { lease_id: { type: "string" } } : {}),
          ...(stalled ? { last_progress_at: { type: "string", format: "date-time" } } : {}),
          ...(lifecycle ? { status: { type: "string", enum: statuses } } : {}),
          ...(instruction ? { instruction_seq: { type: "integer", minimum: 1 } } : {}),
        },
        required: [
          ...(loop ? ["scheduled_for"] : ["project_id", "task_id"]),
          ...(stalled || lifecycle ? ["lease_id"] : []),
          ...(stalled ? ["last_progress_at"] : []),
          ...(lifecycle ? ["status"] : []),
          ...(instruction ? ["instruction_seq"] : []),
        ],
        additionalProperties: false,
      },
    };
  });
}

async function activeProject(env: Env, principal: McpPrincipal, project: string) {
  if (!principal.projects.includes(project)) return false;
  return Boolean(
    await env.DB.prepare("SELECT 1 FROM projects WHERE id=? AND status='active'")
      .bind(project)
      .first(),
  );
}

async function subscriptionKey(
  owner: McpPrincipal,
  target: URL,
  name: EventName,
  project: string | null,
) {
  return `sub_${await sha256Hex(JSON.stringify([owner.id, target.href, name, project]))}`;
}

async function createSubscription(
  env: Env,
  owner: McpPrincipal,
  value: unknown,
  transport: typeof fetch,
) {
  const input = subscribe.parse(value);
  if (input.name === "task.stalled" && env.MCP_STALLED_EVENTS_ENABLED !== "1")
    throw new RpcError(-32001, "This event is not enabled");
  const loop = input.name === "loop";
  const minutes = input.arguments.interval_minutes;
  const project = input.arguments.project_id ?? null;
  if (loop ? minutes === undefined || project !== null : minutes !== undefined || project === null)
    throw new RpcError(-32602, loop ? "Provide interval_minutes only" : "Provide project_id only");
  const interval = minutes === undefined ? null : minutes * 60_000;
  if (project !== null && !(await activeProject(env, owner, project)))
    throw new RpcError(-32001, "Project is not permitted");
  const allowedOrigins = configuredWebhookOrigins(env.MCP_WEBHOOK_ORIGINS);
  const target = callbackTarget(input.delivery.url, allowedOrigins);
  if (!target)
    throw new RpcError(-32015, "Callback endpoint is not allowed", { reason: "invalid_url" });
  try {
    callbackSecret(input.delivery.secret);
  } catch {
    throw new RpcError(-32602, "Invalid callback signing secret");
  }

  // Keep the receipt ID on renewal for a subscription upgraded from project-scoped loops.
  const previousId = loop
    ? await env.DB.prepare(
        "SELECT id FROM mcp_event_subscriptions WHERE principal_id=? AND target=? AND event_name='loop.tick' AND expires_at>? ORDER BY expires_at DESC,id LIMIT 1",
      )
        .bind(owner.id, target.href, Date.now())
        .first<string>("id")
    : null;
  const subscriptionId = previousId ?? (await subscriptionKey(owner, target, input.name, project));
  const digest = await sha256Hex(input.delivery.secret);
  const master = env.MCP_EVENTS_ENCRYPTION_KEY;
  if (!master) throw new RpcError(-32603, "Event storage not configured");
  const existing = await env.DB.prepare(
    "SELECT secret_digest,verified_at,expires_at,loop_interval_ms,loop_next_at FROM mcp_event_subscriptions WHERE id=?",
  )
    .bind(subscriptionId)
    .first<{
      secret_digest: string;
      verified_at: number;
      expires_at: number;
      loop_interval_ms: number | null;
      loop_next_at: number | null;
    }>();
  let checkedAt = Date.now();
  if (
    existing &&
    existing.expires_at > checkedAt &&
    existing.verified_at + verificationTtl > checkedAt &&
    equalHex(digest, existing.secret_digest)
  ) {
    checkedAt = existing.verified_at;
  } else {
    const reason = await verifyCallback(
      target.href,
      subscriptionId,
      input.delivery.secret,
      transport,
      allowedOrigins,
    );
    if (reason) throw new RpcError(-32015, "Callback verification failed", { reason });
    checkedAt = Date.now();
  }
  const refreshAt = Date.now();
  const lifetime = interval === null ? maxTtl : maxLoopTtl;
  const expires = Math.min(
    refreshAt + Math.min(input.ttlMs ?? lifetime, lifetime),
    owner.tokenExpiresAt ?? Number.POSITIVE_INFINITY,
  );
  if (expires <= refreshAt) throw new RpcError(-32001, "Access has expired");
  if (interval !== null) {
    const next =
      existing && existing.expires_at > refreshAt && existing.loop_interval_ms === interval
        ? (existing.loop_next_at ?? refreshAt + interval)
        : refreshAt + interval;
    if (expires <= next) throw new RpcError(-32001, "Subscription expires before the next tick");
  }
  const encrypted = await encryptCallbackSecret(input.delivery.secret, master, subscriptionId);
  await env.DB.prepare(
    `INSERT INTO mcp_event_subscriptions
      (id,principal_id,project_id,event_name,target,secret_ciphertext,secret_digest,verified_at,expires_at,loop_interval_ms,loop_next_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      previous_secret_ciphertext=CASE
        WHEN secret_digest<>excluded.secret_digest AND expires_at>? THEN secret_ciphertext
        WHEN previous_secret_until>? THEN previous_secret_ciphertext ELSE NULL END,
      previous_secret_until=CASE
        WHEN secret_digest<>excluded.secret_digest AND expires_at>? THEN ?
        WHEN previous_secret_until>? THEN previous_secret_until ELSE NULL END,
      secret_ciphertext=excluded.secret_ciphertext,secret_digest=excluded.secret_digest,
      verified_at=excluded.verified_at,expires_at=excluded.expires_at,
      loop_next_at=CASE WHEN loop_interval_ms IS excluded.loop_interval_ms
        AND expires_at>? THEN loop_next_at ELSE excluded.loop_next_at END,
      loop_interval_ms=excluded.loop_interval_ms,gone_response_count=0`,
  )
    .bind(
      subscriptionId,
      owner.id,
      project,
      loop ? "loop.tick" : input.name,
      target.href,
      encrypted,
      digest,
      checkedAt,
      expires,
      interval,
      interval === null ? null : refreshAt + interval,
      refreshAt,
      refreshAt,
      refreshAt,
      Math.min(expires, refreshAt + 5 * 60_000),
      refreshAt,
      refreshAt,
    )
    .run();
  return {
    id: subscriptionId,
    refreshBefore: new Date(expires).toISOString(),
    cursor: null,
    truncated: false,
  };
}

const rpc = z.object({
  jsonrpc: z.literal("2.0"),
  method: z.string(),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  params: z.record(z.unknown()).optional(),
});

const taskStatusTool = {
  name: "get_task_status",
  description: "Read current status for a task in an authorized Quartetto project.",
  inputSchema: {
    type: "object",
    properties: { ...projectSchema.properties, task_id: { type: "string" } },
    required: ["project_id", "task_id"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
};

const startTool = {
  name: "submit_worker_start",
  description:
    "Delegate real work on a registered project. Creates a task and queues its Worker in one call. Check get_worker_start with the same project_id and request_id until assigned. A receipt alone does not mean the work ran. For read-only checks request the measured result in text_artifact. Keep existing revision IDs in the text.",
  inputSchema: {
    type: "object",
    properties: {
      ...projectSchema.properties,
      request_id: {
        type: "string",
        pattern: idPattern.source,
        description: "Unique ID for this request. Reuse it only to retry an identical submission.",
      },
      kind: { type: "string", description: "Worker to run, independent of the chat client." },
      provider_id: {
        type: "string",
        description:
          "Optional exact API provider for claude-api. Session reuse keeps the original provider.",
      },
      host_id: {
        type: "string",
        pattern: SLUG_RE.source,
        description:
          "Optional exact registered work host ID. Never falls back to a different host. For reuse it must match the previous lease. Omit for automatic placement.",
      },
      goal: {
        type: "string",
        minLength: 1,
        maxLength: 8000,
        description:
          "Work to do in the selected project. The first sentence is shown as the task title, so start with a short name for the work. A single GitHub repository-root URL declares the target repository. If Hub returns project_repo_mismatch, use its suggested_project_id when present; no task was started.",
      },
      branch: {
        type: "string",
        maxLength: 240,
        description:
          "Specify only when the task names its work branch; otherwise use project policy.",
      },
      acceptance: {
        type: "array",
        description: "Concrete checks the Worker must perform and report.",
        items: { type: "string", minLength: 1, maxLength: 1000 },
        minItems: 1,
        maxItems: 20,
      },
    },
    required: ["project_id", "request_id", "kind", "goal", "acceptance"],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
};

const existingTaskStart = {
  name: "submit_worker_start_for_task",
  description:
    "Queue a Worker against your own MCP-created task using its creation receipt and current version.",
  inputSchema: {
    ...startTool.inputSchema,
    properties: {
      ...startTool.inputSchema.properties,
      task_id: { type: "string" },
      creation_request_id: { type: "string" },
      original_task_title: { type: "string", minLength: 1, maxLength: 200 },
      expected_updated_at: { type: "string", format: "date-time" },
    },
    required: [
      ...startTool.inputSchema.required,
      "task_id",
      "creation_request_id",
      "original_task_title",
      "expected_updated_at",
    ],
  },
  annotations: startTool.annotations,
};
const reuseRun = {
  ...existingTaskStart,
  name: "reuse_worker_run",
  description:
    "Reuse only your completed compatible Worker session for a different task that you created in the same project.",
  inputSchema: {
    ...existingTaskStart.inputSchema,
    properties: {
      ...existingTaskStart.inputSchema.properties,
      source_request_id: { type: "string" },
      source_lease_id: { type: "string" },
      source_version: { type: "integer", minimum: 0 },
    },
    required: [
      ...existingTaskStart.inputSchema.required,
      "source_request_id",
      "source_lease_id",
      "source_version",
    ],
  },
};
const startStatusTool = {
  name: "get_worker_start",
  description:
    "Track the original submission. For pending or queued, check again without resubmitting. wait_reason is the latest placement check; muse_profile_queue waits for an earlier Muse send on the same browser profile and queue_ahead counts requests ahead; unity_slots_full and workload_memory_full wait for heavy work on the host to finish and then start by themselves. host_confirmed verifies a requested work host. For Muse, delivery_status=unknown means do not resubmit. not_sent confirms no dispatch.",
  inputSchema: {
    type: "object",
    properties: { ...projectSchema.properties, request_id: { type: "string" } },
    required: ["project_id", "request_id"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
};

const artifactTool = {
  name: "list_task_artifacts",
  description:
    "List artifact metadata for a task, including worker_text records. Does not return their contents, local paths or signed URLs.",
  inputSchema: taskStatusTool.inputSchema,
  annotations: { readOnlyHint: true },
};

function startPrincipal(env: Env, owner: McpPrincipal, run = false) {
  const clientId = run ? owner.run_client_id : owner.start_client_id;
  if (!clientId) return null;
  // An unrelated short-lived HTTP intake grant is never inherited by an MCP identity.
  const grant = mcpStartGrants(env).find((entry) => entry.id === clientId);
  if (!grant || Date.parse(grant.expires_at) <= Date.now()) return null;
  const projects = grant.projects.filter((project) => owner.projects.includes(project));
  return projects.length ? { ...grant, projects } : null;
}

function startTools(env: Env, principal: McpPrincipal) {
  const grant = startPrincipal(env, principal);
  if (!grant) return [];
  const existing = grant.projects.some((project) =>
    principal.existing_task_start_projects?.includes(project),
  );
  const tools = [
    startTool,
    ...(existing ? [existingTaskStart] : []),
    ...(existing && principal.run_permissions?.includes("reuse") ? [reuseRun] : []),
  ];
  // 認証主体ごとに別の定義を作る。共有のスキーマに他の接続の許可を残さない。
  const kind = { ...startTool.inputSchema.properties.kind, enum: [...new Set(grant.kinds)] };
  return [
    ...tools.map(({ inputSchema, ...tool }) => ({
      ...tool,
      inputSchema: { ...inputSchema, properties: { ...inputSchema.properties, kind } },
    })),
    startStatusTool,
  ];
}

function toolResult(result: object) {
  return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
}

function wakeTarget(env: Env, principal: McpPrincipal) {
  const hook = principal.wake_webhook;
  if (!hook || !env.MCP_EVENTS_ENCRYPTION_KEY) return null;
  const url = callbackTarget(hook.url, configuredWebhookOrigins(env.MCP_WEBHOOK_ORIGINS));
  if (!url) return null;
  try {
    callbackSecret(hook.secret);
    return { mode: "webhook" as const, url: url.href, secret: hook.secret };
  } catch {
    return null;
  }
}

function wakeTools(env: Env, principal: McpPrincipal) {
  if (!wakeTarget(env, principal)) return [];
  const names = events.filter(
    (name) => name !== "task.stalled" || env.MCP_STALLED_EVENTS_ENABLED === "1",
  );
  const definition = (
    name: string,
    description: string,
    properties: object,
    required: string[],
    readOnlyHint = false,
  ) => ({
    name,
    description,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
    annotations: {
      readOnlyHint,
      destructiveHint: name === "unsubscribe_event",
      openWorldHint: name === "subscribe_event",
    },
  });
  return [
    definition(
      "list_event_subscriptions",
      "List available events and active subscriptions for your configured wake receiver.",
      {},
      [],
      true,
    ),
    definition(
      "subscribe_event",
      "Subscribe or renew a wake event. For loop supply interval_minutes only. For other events supply project_id only. Renew before refreshBefore.",
      {
        name: { type: "string", enum: names },
        ...projectSchema.properties,
        interval_minutes: { type: "integer", minimum: 1, maximum: 1440 },
      },
      ["name"],
    ),
    definition(
      "unsubscribe_event",
      "Stop one wake subscription by its ID from list_event_subscriptions.",
      { subscription_id: { type: "string" } },
      ["subscription_id"],
    ),
  ];
}

async function callWakeTool(
  env: Env,
  principal: McpPrincipal,
  name: string,
  args: unknown,
  transport: typeof fetch,
) {
  const delivery = wakeTarget(env, principal);
  if (!delivery) throw new RpcError(-32001, "Wake receiver is not configured");
  if (name === "subscribe_event") {
    const { name: event, ...input } = subscriptionArguments
      .extend({ name: z.enum(events) })
      .parse(args);
    return toolResult(
      await createSubscription(
        env,
        principal,
        { name: event, arguments: input, delivery },
        transport,
      ),
    );
  }
  if (name === "unsubscribe_event") {
    const { subscription_id } = z
      .object({ subscription_id: z.string().regex(/^sub_[a-f0-9]{64}$/) })
      .strict()
      .parse(args);
    await env.DB.prepare(
      "DELETE FROM mcp_event_subscriptions WHERE principal_id=? AND target=? AND id=?",
    )
      .bind(principal.id, delivery.url, subscription_id)
      .run();
    return toolResult({ subscription_id, active: false });
  }
  z.object({}).strict().parse(args);
  const rows =
    await env.DB.prepare(`SELECT s.id,s.event_name,s.project_id,s.loop_interval_ms,s.loop_next_at,s.expires_at
    FROM mcp_event_subscriptions s LEFT JOIN projects p ON s.project_id=p.id
    WHERE s.principal_id=? AND s.target=? AND s.expires_at>? AND (s.project_id IS NULL OR p.status='active')
    ORDER BY s.id`)
      .bind(principal.id, delivery.url, Date.now())
      .all<{
        id: string;
        event_name: StoredEventName;
        project_id: string | null;
        loop_interval_ms: number | null;
        loop_next_at: number | null;
        expires_at: number;
      }>();
  return toolResult({
    events: events
      .filter((event) => event !== "task.stalled" || env.MCP_STALLED_EVENTS_ENABLED === "1")
      .map((name) => ({ name, description: descriptions[name] })),
    subscriptions: rows.results
      .filter((r) => !r.project_id || principal.projects.includes(r.project_id))
      .map((r) => ({
        id: r.id,
        name: r.event_name === "loop.tick" ? "loop" : r.event_name,
        ...(r.loop_interval_ms && r.loop_next_at
          ? {
              interval_minutes: r.loop_interval_ms / 60000,
              next_at: new Date(r.loop_next_at).toISOString(),
            }
          : { project_id: r.project_id }),
        refreshBefore: new Date(r.expires_at).toISOString(),
      })),
  });
}

async function callTool(
  env: Env,
  principal: McpPrincipal,
  params: unknown,
  transport: typeof fetch,
) {
  const base = z
    .object({
      name: z.string(),
      arguments: z.unknown().optional(),
      _meta: z.record(z.unknown()).optional(),
    })
    .strict()
    .parse(params);
  if (["list_event_subscriptions", "subscribe_event", "unsubscribe_event"].includes(base.name))
    return callWakeTool(env, principal, base.name, base.arguments ?? {}, transport);
  if (base.name.startsWith("console_"))
    return toolResult(await callConsoleTool(env, principal, base.name, base.arguments ?? {}));
  if (isReviewReadTool(base.name)) {
    const result = await readReviewMetadata(env, principal, base.name, base.arguments ?? {});
    if ("data" in result) return toolResult(result.data);
    if (result.error === "denied") throw new RpcError(-32001, "Review read is not permitted");
    return { content: [{ type: "text", text: "Not found." }], isError: true };
  }
  if (isTaskWriteTool(base.name)) {
    const result = await writeTaskMetadata(env, principal, base.name, base.arguments ?? {});
    if ("data" in result) return toolResult(result.data);
    if (result.error === "denied") throw new RpcError(-32001, "Task write is not permitted");
    if (result.error === "conflict") throw new RpcError(-32009, "Task or idempotency conflict");
    return { content: [{ type: "text", text: "Task not found." }], isError: true };
  }
  if (isTaskMetadataTool(base.name)) {
    const metadata = await readTaskMetadata(env, principal, base.name, base.arguments ?? {});
    if ("data" in metadata) return toolResult(metadata.data);
    if (metadata.error === "not_found")
      return { content: [{ type: "text", text: "Task not found." }], isError: true };
    if (metadata.error === "denied") throw new RpcError(-32001, "Project is not permitted");
    throw new RpcError(-32602, "Invalid cursor for this listing");
  }
  const input = z
    .object({
      name: z.enum([
        taskStatusTool.name,
        startTool.name,
        existingTaskStart.name,
        reuseRun.name,
        startStatusTool.name,
        artifactTool.name,
        ...runToolNames,
      ] as [string, ...string[]]),
      arguments: z.object({ project_id: id }).passthrough(),
      _meta: z.record(z.unknown()).optional(),
    })
    .strict()
    .parse(params);
  const { project_id } = input.arguments;
  if (!(await activeProject(env, principal, project_id)))
    throw new RpcError(-32001, "Project is not permitted");
  const runTool = runToolNames.find((name) => name === input.name);
  if (runTool) {
    const grant = startPrincipal(env, principal, true);
    if (!grant) throw new RpcError(-32001, "Worker operation is not permitted");
    return toolResult(await callRunTool(env, principal, grant, runTool, input.arguments));
  }
  if (input.name === existingTaskStart.name || input.name === reuseRun.name) {
    const reuse = input.name === reuseRun.name;
    const grant = startPrincipal(env, principal);
    const expiresAt = principal.operationExpiresAt ?? principal.tokenExpiresAt;
    if (
      !grant ||
      !expiresAt ||
      !principal.existing_task_start_projects?.includes(project_id) ||
      !grant.projects.includes(project_id) ||
      (reuse && !principal.run_permissions?.includes("reuse"))
    )
      throw new RpcError(-32001, "Start on an existing task is not permitted");
    const existing = z
      .object({
        project_id: id,
        request_id: id,
        kind: id,
        host_id: z.string().regex(SLUG_RE).optional(),
        provider_id: id.optional(),
        goal: z.string(),
        branch: workerBranch.optional(),
        acceptance: z.array(z.string()).min(1),
        task_id: id,
        creation_request_id: id,
        original_task_title: z.string().min(1).max(200),
        expected_updated_at: z.string().datetime({ precision: 3 }),
      })
      .strict();
    const requestArgs = reuse
      ? existing
          .extend({
            source_request_id: id,
            source_lease_id: id,
            source_version: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
          })
          .parse(input.arguments)
      : existing.parse(input.arguments);
    const {
      task_id,
      creation_request_id,
      original_task_title,
      expected_updated_at,
      source_request_id,
      source_lease_id,
      source_version,
      ...request
    } = requestArgs as z.infer<typeof existing> & {
      source_request_id?: string;
      source_lease_id?: string;
      source_version?: number;
    };
    if (
      !(await verifyTaskCreationReceipt(
        env,
        principal,
        project_id,
        task_id,
        creation_request_id,
        original_task_title,
      ))
    )
      throw notFound("task");
    return toolResult(
      await submitExternalStart(env, grant, request, principal.id, {
        task_id,
        expected_updated_at,
        expires_at: Math.min(expiresAt, Date.parse(grant.expires_at)),
        source_request_id,
        source_lease_id,
        source_version,
      }),
    );
  }
  if (input.name === startTool.name || input.name === startStatusTool.name) {
    const grant = startPrincipal(env, principal);
    if (!grant) throw new RpcError(-32001, "Start permission is not configured");
    if (input.name === startTool.name) {
      const request = z
        .object({
          project_id: id,
          request_id: id,
          kind: id,
          host_id: z.string().regex(SLUG_RE).optional(),
          provider_id: id.optional(),
          goal: z.string(),
          branch: workerBranch.optional(),
          acceptance: z.array(z.string()).min(1),
        })
        .strict()
        .parse(input.arguments);
      return toolResult(await submitExternalStart(env, grant, request, principal.id));
    }
    const key = z
      .object({ project_id: id, request_id: id })
      .strict()
      .parse(input.arguments).request_id;
    return toolResult(await externalStartStatus(env, grant, key, project_id, principal.id));
  }
  const task = z.object({ project_id: id, task_id: id }).strict().parse(input.arguments).task_id;
  const result = await env.DB.prepare(
    "SELECT id AS task_id,project_id,status,updated_at FROM tasks WHERE id=? AND project_id=?",
  )
    .bind(task, project_id)
    .first();
  if (!result) return { content: [{ type: "text", text: "Task not found." }], isError: true };
  if (input.name === artifactTool.name) {
    const { results } = await env.DB.prepare(
      "SELECT id,kind,state,updated_at FROM artifacts WHERE task_id=? ORDER BY updated_at DESC,id LIMIT 50",
    )
      .bind(task)
      .all<{ id: string; kind: string; state: string | null; updated_at: string }>();
    return toolResult({
      task_id: task,
      project_id,
      artifacts: results.map((row) => ({ ...row, ...mcpArtifactFields(row) })),
    });
  }
  return toolResult(result);
}

async function dispatch(
  env: Env,
  principal: McpPrincipal,
  message: z.infer<typeof rpc>,
  transport: typeof fetch,
) {
  const params = message.params ?? {};
  const callbackOrigins = configuredWebhookOrigins(env.MCP_WEBHOOK_ORIGINS);
  const eventsEnabled = !!env.MCP_EVENTS_ENCRYPTION_KEY && callbackOrigins.size > 0;
  const capabilities = eventsEnabled ? { events: {}, tools: {} } : { tools: {} };
  switch (message.method) {
    case "initialize": {
      const versions = ["2025-03-26", "2025-06-18", "2025-11-25"];
      const requested = params.protocolVersion;
      const grant = startPrincipal(env, principal);
      const canReadRun =
        grant &&
        principal.run_permissions?.includes("read") &&
        principal.run_client_id === grant.id;
      return {
        protocolVersion:
          typeof requested === "string" && versions.includes(requested) ? requested : versions[2],
        capabilities,
        serverInfo: { name: "quartetto", version: "0.1.0" },
        ...(grant
          ? {
              instructions: [
                "For requested project work, use list_projects to identify the project and submit_worker_start to create and run the task.",
                "Follow the same request_id with get_worker_start while pending or queued.",
                "Each machine reuses one existing clone per project. Do not ask a Worker for a separate clone, worktree, or copy, even for verification. If that clone holds other unfinished work, the start stops with the reason: choose another machine or ask the user.",
                ...(canReadRun
                  ? [
                      "Once assigned, use get_worker_run for progress and results. Check the actual report and task status before claiming completion.",
                    ]
                  : []),
              ].join(" "),
            }
          : {}),
      };
    }
    case "server/discover":
      return {
        resultType: "complete",
        supportedVersions: ["2026-07-28"],
        capabilities,
      };
    case "ping":
      return {};
    case "events/list":
      return {
        events: eventsEnabled
          ? definitions().filter(
              (event) => event.name !== "task.stalled" || env.MCP_STALLED_EVENTS_ENABLED === "1",
            )
          : [],
      };
    case "events/subscribe":
      if (!eventsEnabled) throw new RpcError(-32001, "Events are not configured");
      return createSubscription(env, principal, params, transport);
    case "events/unsubscribe": {
      const input = subscribe
        .pick({ name: true, arguments: true, _meta: true })
        .extend({
          delivery: z.object({ mode: z.literal("webhook"), url: z.string().max(2048) }),
        })
        .strict()
        .parse(params);
      const target = callbackTarget(input.delivery.url, callbackOrigins);
      if (!target)
        throw new RpcError(-32015, "Callback endpoint is not allowed", { reason: "invalid_url" });
      if (input.name === "loop") {
        if (input.arguments.project_id !== undefined)
          throw new RpcError(-32602, "loop is not scoped to a project");
        await env.DB.prepare(
          "DELETE FROM mcp_event_subscriptions WHERE principal_id=? AND target=? AND event_name='loop.tick'",
        )
          .bind(principal.id, target.href)
          .run();
        return {};
      }
      const project = input.arguments.project_id;
      if (!project || input.arguments.interval_minutes !== undefined)
        throw new RpcError(-32602, "Provide project_id only");
      const subscriptionId = await subscriptionKey(principal, target, input.name, project);
      await env.DB.prepare("DELETE FROM mcp_event_subscriptions WHERE id=? AND principal_id=?")
        .bind(subscriptionId, principal.id)
        .run();
      return {};
    }
    case "tools/list":
      return {
        tools: [
          taskStatusTool,
          artifactTool,
          ...taskMetadataTools,
          ...wakeTools(env, principal),
          ...consoleTools(principal),
          ...(principal.review_read_projects?.length ? reviewReadTools : []),
          ...(startPrincipal(env, principal, true) ? runToolDefinitions(principal) : []),
          ...(principal.task_write_projects?.length ? taskWriteTools : []),
          ...startTools(env, principal),
        ],
      };
    case "tools/call":
      return callTool(env, principal, params, transport);
    default:
      throw new RpcError(-32601, "Method not found");
  }
}

export async function mcpRpc(
  request: Request,
  env: Env,
  transport: typeof fetch = (input, init) => globalThis.fetch(input, init),
): Promise<Response> {
  if (env.MCP_ENABLED !== "1") return new Response(null, { status: 404 });
  const principal = env.MCP_EVENTS_OAUTH
    ? await mcpOAuthVerify(request, env)
    : await authenticateMcpBearer(env, request.headers.get("Authorization"));
  if (!principal) {
    return env.MCP_EVENTS_OAUTH
      ? mcpOAuthChallenge(request, env)
      : new Response(null, { status: 401 });
  }
  const value: unknown = await request.json().catch(() => undefined);
  const parsed = rpc.safeParse(value);
  if (!parsed.success)
    return Response.json({
      jsonrpc: "2.0",
      id: null,
      error: { code: value === undefined ? -32700 : -32600, message: "Invalid request" },
    });
  // Notifications are acknowledged without dispatching anything that could mutate persistence.
  if (parsed.data.id === undefined) return new Response(null, { status: 202 });
  try {
    const result = await dispatch(env, principal, parsed.data, transport);
    return Response.json({ jsonrpc: "2.0", id: parsed.data.id, result });
  } catch (caught) {
    const err =
      caught instanceof RpcError
        ? caught
        : caught instanceof z.ZodError
          ? new RpcError(-32602, "Invalid params")
          : caught instanceof ApiError && caught.status < 500
            ? new RpcError(-32000, caught.message, {
                code: caught.code,
                ...(caught.code === "project_repo_mismatch" &&
                typeof caught.details.suggested_project_id === "string"
                  ? { suggested_project_id: caught.details.suggested_project_id }
                  : {}),
              })
            : new RpcError(-32603, "Internal error");
    return Response.json({
      jsonrpc: "2.0",
      id: parsed.data.id,
      error: { code: err.code, message: err.message, data: err.data },
    });
  }
}

type Delivery = {
  event_id: string;
  subscription_id: string;
  attempts: number;
  event_name: StoredEventName;
  task_id: string | null;
  project_id: string | null;
  lease_id: string | null;
  activity_at: string | null;
  occurred_at: string;
  lifecycle_status: string | null;
  instruction_seq: number | null;
  principal_id: string;
  target: string;
  secret_ciphertext: string;
  previous_secret_ciphertext: string | null;
  expires_at: number;
  verified_at: number;
};

/** Register targeted outbox delivery in an HTTP or service-binding execution lifetime. */
export function createTaskEventScheduler(
  env: Env,
  ctx: { waitUntil(promise: Promise<unknown>): void },
): Env["scheduleTaskEvent"] {
  if (
    env.MCP_ENABLED !== "1" ||
    !(env.MCP_EVENTS_CLIENTS || env.MCP_EVENTS_OAUTH) ||
    !env.MCP_EVENTS_ENCRYPTION_KEY ||
    !configuredWebhookOrigins(env.MCP_WEBHOOK_ORIGINS).size
  )
    return undefined;
  return (taskId, occurredAt) => {
    ctx.waitUntil(
      deliverMcpEvents(env, fetch, { taskId, occurredAt }).catch((err) => {
        console.error(
          "Immediate MCP event delivery failed",
          err instanceof Error ? err.name : "unknown",
        );
      }),
    );
  };
}

export async function deliverMcpEvents(
  env: Env,
  transport: typeof fetch = (input, init) => globalThis.fetch(input, init),
  immediate?: { taskId: string; occurredAt: string } | "loop",
) {
  const master = env.MCP_EVENTS_ENCRYPTION_KEY;
  const callbackOrigins = configuredWebhookOrigins(env.MCP_WEBHOOK_ORIGINS);
  if (
    env.MCP_ENABLED !== "1" ||
    !master ||
    !(env.MCP_EVENTS_CLIENTS || env.MCP_EVENTS_OAUTH) ||
    !callbackOrigins.size
  )
    return;
  const allowed = await mcpOwners(env);
  const owners = new Map(allowed.map((entry) => [entry.id, entry]));
  const at = Date.now();
  if (owners.size === 0) return;
  const db = env.DB;
  if (immediate === "loop") {
    // After an outage, send the latest due tick once instead of flooding stale wakeups.
    // One D1 statement advances the cursor and inserts its durable outbox entry.
    await db
      .prepare(
        `UPDATE mcp_event_subscriptions
       SET loop_next_at=?-((?-loop_next_at)%loop_interval_ms)+loop_interval_ms
       WHERE id IN (
         SELECT id FROM mcp_event_subscriptions
         WHERE event_name='loop.tick' AND loop_next_at<=? AND expires_at>?
         ORDER BY loop_next_at,id LIMIT 16
       )`,
      )
      .bind(at, at, at, at)
      .run();
  }
  if (!immediate)
    await db.batch([
      db.prepare("DELETE FROM mcp_task_progress_samples WHERE last_seen<?").bind(at - maxTtl),
      db.prepare("DELETE FROM mcp_event_subscriptions WHERE expires_at<=?").bind(at),
      db
        .prepare(
          "UPDATE mcp_event_subscriptions SET previous_secret_ciphertext=NULL,previous_secret_until=NULL WHERE previous_secret_until<=?",
        )
        .bind(at),
      db
        .prepare("DELETE FROM mcp_task_events WHERE occurred_at<?")
        .bind(new Date(at - 7 * maxTtl).toISOString()),
    ]);
  // A loop's D1 trigger stamps the outbox with its current clock. The initial
  // deadline can be older than that stamp when the write crosses a second.
  const dispatchAt = immediate === "loop" ? Date.now() : at;
  const claim = crypto.randomUUID();
  const scoped = immediate && immediate !== "loop" ? immediate : undefined;
  // A task callback is narrow: visit the indexed event occurrence first, then its
  // delivery primary keys. Walking all due deliveries multiplies work on a backlog.
  const candidates = scoped
    ? `SELECT d.event_id,d.subscription_id FROM mcp_task_events e
        CROSS JOIN mcp_event_deliveries d INDEXED BY sqlite_autoindex_mcp_event_deliveries_1
          ON d.event_id=e.id
        WHERE e.task_id=? AND e.occurred_at=? AND d.status='pending' AND d.due_at<=?
        ORDER BY d.due_at LIMIT 16`
    : `SELECT event_id,subscription_id FROM mcp_event_deliveries INDEXED BY mcp_event_deliveries_due
        WHERE status='pending' AND due_at<=? ${
          immediate === "loop"
            ? "AND EXISTS (SELECT 1 FROM mcp_task_events e WHERE e.id=mcp_event_deliveries.event_id AND e.event_name='loop.tick')"
            : ""
        } ORDER BY due_at LIMIT 16`;
  const { results: due } = await db
    .prepare(candidates)
    .bind(...(scoped ? [scoped.taskId, scoped.occurredAt, dispatchAt] : [dispatchAt]))
    .all<{ event_id: string; subscription_id: string }>();
  if (due.length === 0) return;
  // 候補を副問い合わせで渡す更新は、本番で配送表全体を読んだ。主キーで1件ずつ取る
  await db.batch(
    due.map((row) =>
      db
        .prepare(
          `UPDATE mcp_event_deliveries SET claim_id=?,due_at=?,attempts=attempts+1
           WHERE event_id=? AND subscription_id=? AND status='pending' AND due_at<=?`,
        )
        .bind(claim, dispatchAt + 60_000, row.event_id, row.subscription_id, dispatchAt),
    ),
  );
  const jobs = await db
    .prepare(
      `SELECT d.event_id,d.subscription_id,d.attempts,e.event_name,e.task_id,e.project_id,
      e.lease_id,e.activity_at,e.occurred_at,e.lifecycle_status,e.instruction_seq,s.principal_id,s.target,s.secret_ciphertext,
      CASE WHEN s.previous_secret_until>? THEN s.previous_secret_ciphertext END AS previous_secret_ciphertext,
      s.expires_at,s.verified_at
      FROM mcp_event_deliveries d JOIN mcp_task_events e ON e.id=d.event_id
      JOIN mcp_event_subscriptions s ON s.id=d.subscription_id WHERE d.claim_id=?`,
    )
    .bind(dispatchAt, claim)
    .all<Delivery>();
  await Promise.all(
    jobs.results.map(async (job) => {
      const owner = owners.get(job.principal_id);
      let result: "accepted" | "failed" | "pending" = "failed";
      let httpCode: number | null = null;
      if (
        owner &&
        job.expires_at > dispatchAt &&
        (job.event_name !== "task.stalled" || env.MCP_STALLED_EVENTS_ENABLED === "1") &&
        callbackTarget(job.target, callbackOrigins) &&
        (job.event_name === "loop.tick"
          ? job.project_id === null
          : job.project_id !== null && (await activeProject(env, owner, job.project_id)))
      ) {
        try {
          const key = await decryptCallbackSecret(
            job.secret_ciphertext,
            master,
            job.subscription_id,
          );
          const data = {
            ...(job.event_name === "loop.tick"
              ? { scheduled_for: job.activity_at }
              : { project_id: job.project_id, task_id: job.task_id }),
            ...(job.event_name === "task.stalled"
              ? { lease_id: job.lease_id, last_progress_at: job.activity_at }
              : {}),
            ...(job.lifecycle_status
              ? { lease_id: job.lease_id, status: job.lifecycle_status }
              : {}),
            ...(job.event_name === "instruction.status"
              ? { instruction_seq: job.instruction_seq }
              : {}),
          };
          const body = JSON.stringify({
            eventId: job.event_id,
            name: job.event_name === "loop.tick" ? "loop" : job.event_name,
            timestamp: job.occurred_at,
            data,
            cursor: null,
          });
          const response = await signedCallback(
            job.target,
            job.subscription_id,
            key,
            job.event_id,
            body,
            transport,
            callbackOrigins,
            job.previous_secret_ciphertext
              ? await decryptCallbackSecret(
                  job.previous_secret_ciphertext,
                  master,
                  job.subscription_id,
                )
              : undefined,
          );
          httpCode = response.status;
          void response.body?.cancel().catch(() => undefined);
          if (response.ok) result = "accepted";
          else if (response.status >= 500 || [408, 425, 429].includes(response.status))
            result = "pending";
        } catch {
          result = "pending";
        }
      }
      if (result === "pending" && job.attempts >= maxDeliveryAttempts) result = "failed";
      const due =
        dispatchAt +
        Math.min(
          60 * 60_000,
          (job.event_name === "loop.tick" ? 60_000 : 600_000) * 2 ** Math.min(3, job.attempts - 1),
        );
      await db
        .prepare(
          `UPDATE mcp_event_deliveries SET status=?,response_code=?,claim_id=NULL,due_at=?
        WHERE event_id=? AND subscription_id=? AND claim_id=?`,
        )
        .bind(result, httpCode, due, job.event_id, job.subscription_id, claim)
        .run();
      // 更新で作り直された購読に、古い届け先の失敗を数えないよう期限と照合時刻で柵を掛ける
      const fence = [job.subscription_id, job.expires_at, job.verified_at];
      if (httpCode === 404 || httpCode === 410) {
        const counted = await db
          .prepare(
            `UPDATE mcp_event_subscriptions SET gone_response_count=gone_response_count+1
             WHERE id=? AND expires_at=? AND verified_at=? RETURNING gone_response_count`,
          )
          .bind(...fence)
          .first<{ gone_response_count: number }>();
        if (counted && counted.gone_response_count >= maxDeliveryAttempts) {
          const deleted = await db
            .prepare(
              `DELETE FROM mcp_event_subscriptions
               WHERE id=? AND expires_at=? AND verified_at=? AND gone_response_count>=? RETURNING id`,
            )
            .bind(...fence, maxDeliveryAttempts)
            .first();
          if (deleted)
            await addEvent(db, { taskId: job.task_id }, "mcp.subscription_stopped", {
              subscription_id: job.subscription_id,
              event_name: job.event_name,
              response_code: httpCode,
              consecutive_gone_responses: counted.gone_response_count,
            });
        }
      } else if (result === "accepted") {
        // 成功のたびには書かず、数えていたときだけ戻す
        await db
          .prepare(
            `UPDATE mcp_event_subscriptions SET gone_response_count=0
             WHERE id=? AND expires_at=? AND verified_at=? AND gone_response_count>0`,
          )
          .bind(...fence)
          .run();
      }
    }),
  );
}
