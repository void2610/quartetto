import { QT_REPORT_STATUSES } from "@quartetto/core/pure/report";
import { EXEC_STATES } from "@quartetto/core/pure/worker";
import { INSTRUCTION_MAX_CHARS } from "@quartetto/core/pure/worker-instruction";
import { z } from "zod";
import { sha256Hex } from "./auth.js";
import { consoleInboxClient } from "./console-inbox.js";
import type { Env } from "./env.js";
import { ApiError, notFound } from "./errors.js";
import type { ExternalClient } from "./external-clients.js";
import type { McpPrincipal } from "./mcp-oauth.js";
import { controlRunnerStart, ownedExternalRun } from "./routes/starts.js";
import { enqueueInstruction } from "./worker-instructions.js";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/);
const target = z.object({ project_id: id, request_id: id }).strict();
const guarded = target.extend({
  lease_id: id,
  expected_version: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
const instruction = guarded.extend({
  instruction_id: id,
  text: z.string().trim().min(1).max(INSTRUCTION_MAX_CHARS),
});
const actionSchema = z.discriminatedUnion("action", [
  guarded.extend({ action: z.literal("cancel") }),
  guarded.extend({ action: z.literal("close") }),
  guarded.extend({
    action: z.literal("set_branch"),
    branch: z
      .string()
      .max(240)
      .regex(/^[A-Za-z0-9][A-Za-z0-9_./-]*$/)
      .refine(
        (b) =>
          b.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock")) &&
          !b.includes("..") &&
          !b.endsWith("."),
      ),
  }),
]);

const fields = { project_id: { type: "string" }, request_id: { type: "string" } };
const fenced = {
  ...fields,
  lease_id: { type: "string" },
  expected_version: { type: "integer", minimum: 0 },
};
const schema = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const writeAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: true };
const definitions = {
  get_worker_run: {
    permission: "read",
    description: "Read status, version and pending action categories for your own assigned Worker.",
    inputSchema: schema(fields),
    annotations: { readOnlyHint: true },
  },
  queue_worker_instruction: {
    permission: "instruct",
    description:
      "Queue text for your owned Worker at the observed version and lease; reuse an instruction ID only with identical text.",
    inputSchema: schema({
      ...fenced,
      instruction_id: { type: "string" },
      text: { type: "string", maxLength: INSTRUCTION_MAX_CHARS },
    }),
    annotations: writeAnnotations,
  },
  control_worker_run: {
    permission: "control",
    description:
      "Request close, cancel, or a branch change on your owned Worker at the observed lease and version. A request is not confirmation of completion.",
    inputSchema: schema(
      {
        ...fenced,
        action: { enum: ["cancel", "close", "set_branch"] },
        branch: { type: "string", maxLength: 240 },
      },
      [...Object.keys(fenced), "action"],
    ),
    annotations: writeAnnotations,
  },
} as const;
export const runToolNames = Object.keys(definitions) as Array<keyof typeof definitions>;

export function runToolDefinitions(principal: McpPrincipal) {
  return runToolNames.flatMap((name) => {
    const { permission, ...tool } = definitions[name];
    return principal.run_permissions?.includes(permission) ? [{ name, ...tool }] : [];
  });
}

function observation(key: string, run: Awaited<ReturnType<typeof ownedExternalRun>>) {
  const result = run.result as Record<string, unknown> | null;
  const state = EXEC_STATES.find((value) => value === result?.state) ?? null;
  const report = result?.status;
  return {
    request_id: key,
    project_id: run.project_id,
    task_id: run.task_id,
    lease_id: run.lease_id,
    version: run.version,
    status: run.status,
    task_status: run.task_status,
    control_pending: run.control,
    result: {
      state,
      report_status: QT_REPORT_STATUSES.find((value) => value === report) ?? null,
    },
    pending_action:
      run.status === "held" && state === "needs_input"
        ? result?.approval_waiting === true
          ? "human_approval"
          : "input"
        : null,
  };
}

export async function callRunTool(
  env: Env,
  principal: McpPrincipal,
  grant: ExternalClient,
  name: keyof typeof definitions,
  payload: unknown,
) {
  if (!principal.run_permissions?.includes(definitions[name].permission))
    throw new ApiError("forbidden", "Worker operation is not permitted");
  const input =
    name === "get_worker_run"
      ? { ...target.parse(payload), kind: "read" as const }
      : name === "queue_worker_instruction"
        ? { ...instruction.parse(payload), kind: "instruction" as const }
        : { ...actionSchema.parse(payload), kind: "control" as const };
  const run = await ownedExternalRun(env, grant, principal.id, input.request_id, input.project_id);
  if (input.kind === "read") return observation(input.request_id, run);
  if (run.lease_id !== input.lease_id) throw notFound("start");
  if (input.kind === "instruction") {
    const key = `mcp_${await sha256Hex(JSON.stringify([principal.id, run.request_id, input.instruction_id]))}`;
    const stored = await enqueueInstruction(
      env.DB,
      {
        request_id: key,
        task_id: run.task_id,
        lease_id: input.lease_id,
        text: input.text,
      },
      { project: run.project_id, run: run.request_id, version: input.expected_version },
    );
    if (stored.state === "queued" && env.CONSOLE_INBOX)
      await consoleInboxClient(env)
        .notify()
        .catch(() => undefined);
    const delivery = await env.DB.prepare(
      "SELECT seq,state FROM worker_instructions WHERE request_id=? AND lease_id=? AND task_id=?",
    )
      .bind(key, input.lease_id, run.task_id)
      .first<{ seq: number; state: typeof stored.state }>();
    if (!delivery) throw notFound("instruction");
    return {
      instruction_id: input.instruction_id,
      instruction_seq: delivery.seq,
      state: delivery.state,
    };
  }
  const { action, lease_id } = input;
  const next = await controlRunnerStart(
    env,
    run.request_id,
    action === "set_branch"
      ? { action, lease_id, brief_branch: input.branch }
      : { action, lease_id },
    { project: run.project_id, version: input.expected_version },
  );
  return observation(input.request_id, next);
}
