import { generateId } from "@quartetto/core";
import { z } from "zod";
import { sha256Hex } from "./auth.js";
import type { Env } from "./env.js";
import type { McpPrincipal } from "./mcp-oauth.js";
import { syncHumanWait } from "./task-state.js";
import { writeTask } from "./task-write.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/);
const title = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((value) => !/\p{Cc}/u.test(value));
export async function verifyTaskCreationReceipt(
  env: Env,
  principal: McpPrincipal,
  project: string,
  task: string,
  request: string,
  originalTitle: string,
) {
  const original = create.parse({ project_id: project, request_id: request, title: originalTitle });
  const [actor, digest] = await Promise.all([
    sha256Hex(principal.id),
    sha256Hex(JSON.stringify(["create_task", original])),
  ]);
  return !!(await env.DB.prepare(
    `SELECT 1 FROM mcp_task_write_requests r JOIN tasks t ON t.id=r.task_id AND t.project_id=r.project_id
     WHERE r.principal_digest=? AND r.project_id=? AND r.request_id=? AND r.task_id=? AND r.input_digest=?`,
  )
    .bind(actor, project, request, task, digest)
    .first());
}

const version = z.string().datetime({ precision: 3 });
const common = { project_id: id, request_id: id, title };
const create = z.object(common).strict();
const update = z.object({ ...common, task_id: id, expected_updated_at: version }).strict();
type Name = "create_task" | "update_task";

const properties = {
  project_id: { type: "string" },
  request_id: {
    type: "string",
    description: "Idempotency key, unique per project and credential.",
  },
  title: { type: "string", minLength: 1, maxLength: 200 },
};
const make = (name: Name, description: string, fields: object, required: string[]) => ({
  name,
  description,
  inputSchema: {
    type: "object",
    properties: { ...properties, ...fields },
    required: ["project_id", "request_id", "title", ...required],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
});
export const taskWriteTools = [
  make("create_task", "Create one open task without assigning or starting a Worker.", {}, []),
  make(
    "update_task",
    "Rename one idle open task; requires the current metadata timestamp and does not change state.",
    { task_id: { type: "string" }, expected_updated_at: { type: "string", format: "date-time" } },
    ["task_id", "expected_updated_at"],
  ),
];

export function isTaskWriteTool(name: string): name is Name {
  return name === "create_task" || name === "update_task";
}

type Result = { data: object } | { error: "not_found" | "denied" | "conflict" };

export async function writeTaskMetadata(
  env: Env,
  principal: McpPrincipal,
  name: Name,
  args: unknown,
): Promise<Result> {
  if (!principal.task_write_projects?.length) return { error: "denied" };
  const rename = name === "update_task" ? update.parse(args) : null;
  const input = rename ?? create.parse(args);
  if (
    !principal.projects.includes(input.project_id) ||
    !principal.task_write_projects.includes(input.project_id)
  )
    return { error: "denied" };
  const db = env.DB;
  const active = await db
    .prepare("SELECT 1 FROM projects WHERE id=? AND status='active'")
    .bind(input.project_id)
    .first();
  if (!active) return { error: "denied" };

  // Do not persist the bearer-derived principal ID directly or store the title in an idempotency row.
  const [principalDigest, inputDigest] = await Promise.all([
    sha256Hex(principal.id),
    sha256Hex(JSON.stringify([name, input])),
  ]);
  const key = [principalDigest, input.project_id, input.request_id] as const;
  const receipt = () =>
    db
      .prepare(
        "SELECT input_digest,task_id FROM mcp_task_write_requests WHERE principal_digest=? AND project_id=? AND request_id=?",
      )
      .bind(...key)
      .first<{ input_digest: string; task_id: string }>();
  const view = async (taskId: string): Promise<Result> => {
    const data = await db
      .prepare(
        `SELECT t.id AS task_id,t.project_id,t.status,t.created_at,t.updated_at FROM tasks t
        JOIN projects p ON p.id=t.project_id AND p.status='active' WHERE t.id=? AND t.project_id=?`,
      )
      .bind(taskId, input.project_id)
      .first();
    return data ? { data } : { error: "not_found" };
  };
  const prior = await receipt();
  if (prior)
    return prior.input_digest === inputDigest ? view(prior.task_id) : { error: "conflict" };

  const taskId = rename?.task_id ?? generateId("task");
  const expectedView = rename ? await view(taskId) : null;
  if (expectedView && "error" in expectedView) return expectedView;
  const at = new Date(
    Math.max(Date.now(), rename ? Date.parse(rename.expected_updated_at) + 1 : 0),
  ).toISOString();
  try {
    await writeTask(env, async (emit) => {
      if (rename) {
        await emit({
          kind: "rename-open",
          id: taskId,
          projectId: input.project_id,
          title: input.title,
          expectedUpdatedAt: rename.expected_updated_at,
          updatedAt: at,
          // changes() is scoped to the immediately preceding guarded update in the same D1 batch.
          together: db
            .prepare(
              `INSERT INTO mcp_task_write_requests(principal_digest,project_id,request_id,input_digest,task_id,applied_at)
             SELECT ?,?,?,?,?,? WHERE changes()=1`,
            )
            .bind(...key, inputDigest, taskId, at),
        });
      } else {
        await emit({
          kind: "insert",
          id: taskId,
          projectId: input.project_id,
          parentId: null,
          title: input.title,
          status: "open",
          notes: "",
          data: "{}",
          createdAt: at,
          updatedAt: at,
          // No active project makes the NOT NULL receipt insert fail and roll the task insert back.
          together: db
            .prepare(
              `INSERT INTO mcp_task_write_requests(principal_digest,project_id,request_id,input_digest,task_id,applied_at)
             VALUES (?,(SELECT id FROM projects WHERE id=? AND status='active'),?,?,?,?)`,
            )
            .bind(...key, inputDigest, taskId, at),
        });
        await syncHumanWait(env, taskId, emit);
      }
    });
  } catch (error) {
    const concurrent = await receipt();
    if (!concurrent) throw error;
    return concurrent.input_digest === inputDigest
      ? view(concurrent.task_id)
      : { error: "conflict" };
  }
  const applied = await receipt();
  if (!applied || applied.input_digest !== inputDigest) return { error: "conflict" };
  return view(applied.task_id);
}
