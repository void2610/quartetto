import { z } from "zod";
import type { Env } from "./env.js";
import type { McpPrincipal } from "./mcp-oauth.js";

type ReadName = "list_projects" | "list_tasks" | "get_task" | "list_agenda";
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/);
const status = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
const limit = z.number().int().min(1).max(50).default(20);
const cursor = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,800}$/)
  .optional();
const schema = (properties: object, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const pageProperties = {
  limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
  cursor: { type: "string", description: "Opaque cursor returned by this tool." },
};
const projectId = { type: "string", description: "Authorized Quartetto project ID." };
const readOnly = { readOnlyHint: true } as const;

export const taskMetadataTools = [
  {
    name: "list_projects",
    description: "List Quartetto project IDs in the current credential's scope.",
    inputSchema: schema(pageProperties),
    annotations: readOnly,
  },
  {
    name: "list_tasks",
    description: "List task IDs, statuses and timestamps for a single authorized project.",
    inputSchema: schema({ ...pageProperties, project_id: projectId, status: { type: "string" } }, [
      "project_id",
    ]),
    annotations: readOnly,
  },
  {
    name: "get_task",
    description: "Read one task's metadata without conversation, instructions, or local paths.",
    inputSchema: schema({ project_id: projectId, task_id: { type: "string" } }, [
      "project_id",
      "task_id",
    ]),
    annotations: readOnly,
  },
  {
    name: "list_agenda",
    description:
      "List task-linked Hub agenda dates and state in one authorized project; no reminder text or options.",
    inputSchema: schema(
      {
        ...pageProperties,
        project_id: projectId,
        task_id: { type: "string" },
        status: { type: "string", enum: ["open", "done", "dropped"], default: "open" },
        kind: {
          type: "string",
          enum: ["question_to_human", "waiting_on", "followup", "rule_candidate"],
        },
      },
      ["project_id"],
    ),
    annotations: readOnly,
  },
] as const satisfies ReadonlyArray<{
  name: ReadName;
  description: string;
  inputSchema: object;
  annotations: object;
}>;

export function isTaskMetadataTool(name: string): name is ReadName {
  return taskMetadataTools.some((tool) => tool.name === name);
}

const agendaStatus = z.enum(["open", "done", "dropped"]);
const agendaKind = z.enum(["question_to_human", "waiting_on", "followup", "rule_candidate"]);
const date = z.string().datetime({ offset: true });
const agendaInput = z
  .object({
    project_id: id,
    task_id: id.optional(),
    status: agendaStatus.default("open"),
    kind: agendaKind.optional(),
    limit,
    cursor,
  })
  .strict();

const marker = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("projects"), id }).strict(),
  z
    .object({
      kind: z.literal("tasks"),
      id,
      project: id,
      status: status.optional(),
      updated: z.string().datetime({ offset: true }),
    })
    .strict(),
  z
    .object({
      kind: z.literal("agenda"),
      project: id,
      task: id.optional(),
      status: agendaStatus,
      agendaKind: agendaKind.optional(),
      due: date.nullable(),
      created: date,
      id,
    })
    .strict(),
]);
type Marker = z.infer<typeof marker>;

function encode(value: Marker) {
  return btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decode(value: string): Marker | undefined {
  try {
    const parsed = marker.safeParse(
      JSON.parse(atob(value.replaceAll("-", "+").replaceAll("_", "/"))),
    );
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

type MetadataResult = { data: object } | { error: "denied" | "cursor" | "not_found" };
type TaskMetadata = {
  task_id: string;
  project_id: string;
  status: string;
  created_at: string;
  updated_at: string;
};

export async function readTaskMetadata(
  env: Env,
  principal: McpPrincipal,
  name: ReadName,
  args: unknown,
): Promise<MetadataResult> {
  if (name === "list_agenda") {
    const input = agendaInput.parse(args);
    if (!principal.projects.includes(input.project_id)) return { error: "denied" };
    const active = await env.DB.prepare("SELECT id FROM projects WHERE id=? AND status='active'")
      .bind(input.project_id)
      .first();
    if (!active) return { error: "denied" };
    const after = input.cursor ? decode(input.cursor) : undefined;
    if (
      input.cursor &&
      (after?.kind !== "agenda" ||
        after.project !== input.project_id ||
        after.task !== input.task_id ||
        after.status !== input.status ||
        after.agendaKind !== input.kind)
    )
      return { error: "cursor" };
    // Real task linkage only. Global/unlinked/conversation agenda has no trustworthy project boundary.
    const conditions = ["p.id=?", "p.status='active'", "a.status=?"];
    const params: (string | number)[] = [input.project_id, input.status];
    if (input.task_id) {
      conditions.push("t.id=?");
      params.push(input.task_id);
    }
    if (input.kind) {
      conditions.push("a.kind=?");
      params.push(input.kind);
    }
    if (after?.kind === "agenda") {
      conditions.push(
        "(a.due_at IS NULL, COALESCE(a.due_at,''), a.created_at, a.id) > (?, ?, ?, ?)",
      );
      params.push(after.due === null ? 1 : 0, after.due ?? "", after.created, after.id);
    }
    const { results } = await env.DB.prepare(
      `SELECT a.id AS agenda_id, t.id AS task_id, p.id AS project_id, a.kind, a.status,
              a.due_at, a.created_at, a.updated_at, a.resolved_at
       FROM projects p JOIN tasks t ON t.project_id=p.id JOIN agenda a ON a.ref=t.id
       WHERE ${conditions.join(" AND ")}
       ORDER BY a.due_at IS NULL, a.due_at, a.created_at, a.id LIMIT ?`,
    )
      .bind(...params, input.limit + 1)
      .all<{
        agenda_id: string;
        due_at: string | null;
        created_at: string;
      }>();
    const page = results.slice(0, input.limit);
    const last = results.length > input.limit ? page.at(-1) : null;
    return {
      data: {
        agenda: page,
        next_cursor: last
          ? encode({
              kind: "agenda",
              project: input.project_id,
              task: input.task_id,
              status: input.status,
              agendaKind: input.kind,
              due: last.due_at,
              created: last.created_at,
              id: last.agenda_id,
            })
          : null,
      },
    };
  }

  if (name === "list_projects") {
    const input = z.object({ limit, cursor }).strict().parse(args);
    const after = input.cursor ? decode(input.cursor) : undefined;
    if (input.cursor && after?.kind !== "projects") return { error: "cursor" };
    // Let storage and current authorization both restrict the result, including for hand-built cursors.
    const projects = JSON.stringify(principal.projects);
    const { results } = await env.DB.prepare(
      "SELECT id AS project_id FROM projects WHERE status='active' AND id IN (SELECT value FROM json_each(?)) AND id>? ORDER BY id LIMIT ?",
    )
      .bind(projects, after?.id ?? "", input.limit + 1)
      .all<{ project_id: string }>();
    const page = results.slice(0, input.limit);
    const next = results.length > input.limit ? page.at(-1)?.project_id : undefined;
    return {
      data: { projects: page, next_cursor: next ? encode({ kind: "projects", id: next }) : null },
    };
  }

  const input =
    name === "get_task"
      ? z.object({ project_id: id, task_id: id }).strict().parse(args)
      : z
          .object({ project_id: id, status, limit, cursor })
          .partial({ status: true })
          .strict()
          .parse(args);
  // IDs are scoped independently of the cursor and independently of the requested row.
  if (!principal.projects.includes(input.project_id)) return { error: "denied" };
  const active = await env.DB.prepare("SELECT 1 FROM projects WHERE id=? AND status='active'")
    .bind(input.project_id)
    .first();
  if (!active) return { error: "denied" };

  if ("task_id" in input) {
    const row = await env.DB.prepare(
      "SELECT t.id AS task_id,t.project_id,t.status,t.created_at,t.updated_at FROM tasks t JOIN projects p ON p.id=t.project_id AND p.status='active' WHERE t.project_id=? AND t.id=?",
    )
      .bind(input.project_id, input.task_id)
      .first<TaskMetadata>();
    return row ? { data: row } : { error: "not_found" };
  }

  const after = input.cursor ? decode(input.cursor) : undefined;
  if (
    input.cursor &&
    (after?.kind !== "tasks" || after.project !== input.project_id || after.status !== input.status)
  )
    return { error: "cursor" };
  const key = after?.kind === "tasks" ? after : undefined;
  const clauses = [
    input.status ? "AND t.status=?" : "",
    key ? "AND (t.updated_at,t.id)<(?,?)" : "",
  ];
  const { results } = await env.DB.prepare(
    `SELECT t.id AS task_id,t.project_id,t.status,t.created_at,t.updated_at
       FROM tasks t JOIN projects p ON p.id=t.project_id AND p.status='active'
       WHERE t.project_id=? ${clauses.join(" ")} ORDER BY t.updated_at DESC,t.id DESC LIMIT ?`,
  )
    .bind(
      input.project_id,
      ...(input.status ? [input.status] : []),
      ...(key ? [key.updated, key.id] : []),
      input.limit + 1,
    )
    .all<TaskMetadata>();
  const page = results.slice(0, input.limit);
  const next = results.length > input.limit ? page.at(-1) : undefined;
  return {
    data: {
      tasks: page,
      next_cursor: next
        ? encode({
            kind: "tasks",
            id: next.task_id,
            project: input.project_id,
            updated: next.updated_at,
            status: input.status,
          })
        : null,
    },
  };
}
