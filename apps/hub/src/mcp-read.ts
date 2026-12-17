import { HUMAN_ARTIFACT_KINDS } from "@quartetto/core/pure/artifact-view";
import { z } from "zod";
import type { Env } from "./env.js";
import { publicHttpsUrl } from "./mcp-event-transport.js";
import { verifyAccessEmail } from "./mcp-oauth.js";

export const mcpReadPath = "/mcp-read";
const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/);
const schema = z
  .object({
    issuer: z.string().regex(/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/),
    audience: z.string().regex(/^[a-f0-9]{64}$/),
    resource: z
      .string()
      .max(1024)
      .refine((value) => {
        const url = publicHttpsUrl(value);
        return url?.href === value && url.pathname === mcpReadPath && !url.search;
      }),
    subjects: z
      .array(
        z
          .object({ sub: z.string().email(), projects: z.array(identifier).min(1).max(50) })
          .strict(),
      )
      .min(1)
      .max(50),
  })
  .strict();
type ReadConfig = z.infer<typeof schema>;

function readConfig(env: Env): ReadConfig | undefined {
  if (!env.MCP_READ_OAUTH) return;
  try {
    const read = schema.parse(JSON.parse(env.MCP_READ_OAUTH));
    const existing = env.MCP_EVENTS_OAUTH ? JSON.parse(env.MCP_EVENTS_OAUTH) : undefined;
    if (
      existing?.audience === read.audience ||
      new Set(read.subjects.map(({ sub }) => sub)).size !== read.subjects.length
    )
      return;
    return read;
  } catch {
    return;
  }
}

const argsSchema = z.object({ project_id: identifier, task_id: identifier }).strict();
const names = ["get_task_status", "list_task_artifacts"] as const;
const tools = names.map((name) => ({
  name,
  description:
    name === "get_task_status"
      ? "Read the status of one task in an authorized project."
      : "Read distinct artifact kinds for one task. Does not return artifact details or URLs.",
  inputSchema: {
    type: "object",
    properties: { project_id: { type: "string" }, task_id: { type: "string" } },
    required: ["project_id", "task_id"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
}));

const rpcSchema = z
  .object({
    jsonrpc: z.literal("2.0"),
    method: z.string(),
    id: z.union([z.string(), z.number(), z.null()]).optional(),
    params: z.record(z.unknown()).optional(),
  })
  .strict();

const callSchema = z
  .object({ name: z.enum(names), arguments: argsSchema, _meta: z.record(z.unknown()).optional() })
  .strict();
const readHeaders = { "Cache-Control": "no-store" };

export async function mcpReadRpc(request: Request, env: Env): Promise<Response> {
  const config = readConfig(env);
  if (!config || request.url !== config.resource)
    return new Response(null, { status: 404, headers: readHeaders });
  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(config.resource).origin)
    return new Response(null, { status: 403, headers: readHeaders });
  const email = await verifyAccessEmail(request, config);
  const projects = config.subjects.find(({ sub }) => sub === email)?.projects;
  if (!projects) return new Response(null, { status: 401, headers: readHeaders });
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { ...readHeaders, Allow: "POST" } });

  const payload = await request.json().catch(() => undefined);
  const parsed = rpcSchema.safeParse(payload);
  const id = parsed.success ? (parsed.data.id ?? null) : null;
  const respond = (value: object) =>
    Response.json({ jsonrpc: "2.0", id, ...value }, { headers: readHeaders });
  const error = (code: number, message: string) => respond({ error: { code, message } });
  if (!parsed.success) return error(payload === undefined ? -32700 : -32600, "Invalid request");
  const { method, params } = parsed.data;
  // This stateless resource acknowledges notifications without executing any RPC.
  if (parsed.data.id === undefined)
    return new Response(null, { status: 202, headers: readHeaders });

  try {
    switch (method) {
      case "initialize": {
        const versions = ["2025-03-26", "2025-06-18", "2025-11-25"];
        const requested = params?.protocolVersion;
        return respond({
          result: {
            protocolVersion:
              typeof requested === "string" && versions.includes(requested)
                ? requested
                : versions[2],
            capabilities: { tools: {} },
            serverInfo: { name: "quartetto-read", version: "0.1.0" },
          },
        });
      }
      case "ping":
        return respond({ result: {} });
      case "tools/list":
        return respond({ result: { tools } });
      case "tools/call":
        break;
      default:
        return error(-32601, "Method not found");
    }

    const call = callSchema.safeParse(params);
    if (!call.success) return error(-32602, "Invalid or unsupported tool call");
    const { project_id, task_id } = call.data.arguments;
    if (!projects.includes(project_id)) return error(-32001, "Project is not permitted");
    const project = await env.DB.prepare("SELECT id FROM projects WHERE id=? AND status='active'")
      .bind(project_id)
      .first();
    if (!project) return error(-32001, "Project is not permitted");
    const taskMissing = () =>
      respond({
        result: { content: [{ type: "text", text: "Task not found." }], isError: true },
      });
    let data: object;
    if (call.data.name === "get_task_status") {
      const task = await env.DB.prepare(
        "SELECT t.status FROM tasks t JOIN projects p ON p.id=t.project_id AND p.status='active' WHERE t.id=? AND t.project_id=?",
      )
        .bind(task_id, project_id)
        .first<{ status: string }>();
      if (!task) return taskMissing();
      data = { project_id, task_id, status: task.status };
    } else {
      // Keep task-to-project verification in the same statement as the artifact read.
      // A left join distinguishes an existing task with no visible artifacts from a missing task.
      const { results } = await env.DB.prepare(
        `SELECT DISTINCT a.kind FROM tasks t
         JOIN projects p ON p.id=t.project_id AND p.status='active'
         LEFT JOIN artifacts a ON a.task_id=t.id AND a.kind IN (${HUMAN_ARTIFACT_KINDS.map(() => "?").join(",")})
         WHERE t.id=? AND t.project_id=? ORDER BY a.kind`,
      )
        .bind(...HUMAN_ARTIFACT_KINDS, task_id, project_id)
        .all<{ kind: string | null }>();
      if (!results.length) return taskMissing();
      data = { project_id, task_id, kinds: results.flatMap(({ kind }) => (kind ? [kind] : [])) };
    }
    return respond({
      result: { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data },
    });
  } catch {
    return error(-32603, "Internal error");
  }
}
