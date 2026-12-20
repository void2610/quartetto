// Console は Hub 全体の操作。project の権限からは導かず、明示された操作だけを登録する。
import { CONSOLE_MESSAGE_ACTIONS } from "@quartetto/core/pure/console";
import { z } from "zod/v4";
import { bytesToBase64 } from "./attachments.js";
import { relayPowerSend, requestConductorPower, reviveConductorIfDown } from "./conductor-power.js";
import { consoleInboxClient, notifyConsoleView } from "./console-inbox.js";
import { createConsoleService, getConductorState, getConversation } from "./console-service.js";
import type { Env } from "./env.js";
import { ApiError } from "./errors.js";
import type { McpPrincipal } from "./mcp-oauth.js";
import { changeRunner, runnerDevices } from "./runner-devices.js";
import { readyRunners } from "./runner-hosts.js";
import { inviteRunner } from "./runner-invitations.js";
import { changeWorkspace } from "./workspace-settings.js";

type Service = ReturnType<typeof createConsoleService>;
const id = z.string().min(1).max(128);
const text = z.string().trim().min(1).max(32000);
const cursor = z.strictObject({ created_at: z.string().datetime(), id });
const limit = z.number().int().min(1).max(50).optional();
const ids = z.array(id).min(1).max(100);
const settings = {
  id,
  enabled: z.boolean(),
  max_concurrency: z.number().int().min(1).max(99).nullable(),
};
const agenda = { id, updated_at: z.string().datetime() };

function operation<T extends z.ZodRawShape>(
  name: string,
  description: string,
  shape: T,
  run: (s: Service, input: z.output<z.ZodObject<T>>, env: Env) => Promise<unknown>,
  write = false,
) {
  const schema = z.strictObject(shape);
  const toolName = `console_${name}`;
  return {
    name: toolName,
    definition: () => ({
      name: toolName,
      description: `Hub-wide Console: ${description}`,
      inputSchema: z.toJSONSchema(schema, { target: "draft-7" }),
      annotations: { readOnlyHint: !write, destructiveHint: write },
    }),
    invoke: (s: Service, args: unknown, env: Env) => {
      const parsed = schema.safeParse(args);
      if (!parsed.success) throw new ApiError("validation_failed", "Invalid Console arguments");
      return run(s, parsed.data, env);
    },
  };
}

const operations = [
  operation("snapshot", "Read the complete Console snapshot across all projects.", {}, (s) =>
    s.snapshot(),
  ),
  operation(
    "wait",
    "Wait up to 25 seconds for a Console change.",
    { timeout_ms: z.number().int().min(1).max(25000) },
    (s, a) => s.waitForChange(a.timeout_ms),
  ),
  operation(
    "media",
    "Read up to 24 KiB of a recording from the given byte offset.",
    { id: z.string().regex(/^med_[0-9a-f]{16}$/), offset: z.number().int().min(0).max(2147483647) },
    async (_, a, env) => {
      if (!env.MEDIA_STORE) throw new ApiError("not_found", "No media store");
      const res = await env.MEDIA_STORE.getByName("media").fetch(`https://media/${a.id}`, {
        headers: { Range: `bytes=${a.offset}-${a.offset + 24575}` },
      });
      if (res.status !== 206) throw new ApiError("not_found", "Media range not found");
      return {
        range: res.headers.get("Content-Range"),
        mime: res.headers.get("Content-Type"),
        data_base64: bytesToBase64(new Uint8Array(await res.arrayBuffer())),
      };
    },
  ),
  operation(
    "invite_runner",
    "Issue a short-lived Runner enrollment code for a new host.",
    { host: id },
    (_, a, env) => inviteRunner(env, a.host),
    true,
  ),
  operation(
    "worker_instruction",
    "Send a Console instruction to an active lease using an idempotency key.",
    { task_id: id, lease_id: id, request_id: id, text },
    (s, a) => s.submitWorkerInstruction(a),
    true,
  ),
  operation("summary", "Read current workload and status.", {}, (s) => s.summary()),
  operation("projects", "List active projects, including hidden ones.", {}, (s) => s.projects()),
  operation("tasks", "List current tasks.", {}, (s) => s.tasks()),
  operation(
    "finished_tasks",
    "Page through finished tasks.",
    { project_id: id.nullable(), limit, offset: z.number().int().nonnegative().optional() },
    (s, a) => s.finishedTasks(a.project_id, a.limit, a.offset),
  ),
  operation("task", "Read task details.", { id }, (s, a) => s.task(a.id)),
  operation("search_tasks", "Find tasks by text.", { query: text }, (s, a) =>
    s.searchTasks(a.query),
  ),
  operation("leases", "List active leases.", {}, (s) => s.leases()),
  operation("prs", "List tracked pull requests.", {}, (s) => s.prs()),
  operation("events", "Read recent Hub events.", {}, (s) => s.events()),
  operation(
    "artifacts",
    "Browse report, PR or commit artifacts.",
    {
      group: z.enum(["report", "pr", "commit"]),
      project_id: id.optional(),
      cursor: cursor.optional(),
      limit,
    },
    (s, a) => s.artifacts(a),
  ),
  operation("agenda", "Read open questions and reminders.", {}, (s) => s.agenda()),
  operation(
    "agenda_list",
    "Page through reminders.",
    { status: z.enum(["open", "done"]), cursor: z.string().max(1024).optional() },
    (s, a) => s.agendaList(a),
  ),
  operation(
    "conversation",
    "Read recent Conductor messages or page backwards.",
    { before: cursor.optional(), limit },
    (s, a, env) =>
      a.before
        ? s.conversationBefore(a.before, a.limit ?? 30)
        : getConversation(env.DB, a.limit ?? 30).then((items) => ({ items })),
  ),
  operation("conductor", "Read Conductor state.", {}, (_, __, env) => getConductorState(env.DB)),
  operation("attachment", "Read an attachment by ID.", { id }, (s, a) => s.attachment(a.id)),
  operation("agents", "List agents.", {}, (s) => s.agents()),
  operation("agent", "Read agent details.", { id }, (s, a) => s.agent(a.id)),
  operation("hosts", "List hosts.", {}, (s) => s.hosts()),
  operation("host", "Read host details.", { id }, (s, a) => s.host(a.id)),
  operation("providers", "List providers.", {}, (s) => s.providers()),
  operation("pools", "Read usage pools.", {}, (s) => s.pools()),
  operation("runners", "List Runner devices.", {}, (_, __, env) => runnerDevices(env)),
  operation(
    "connection_keys",
    "Read device registration metadata, excluding credentials.",
    {},
    (s) => s.connectionKeys(),
  ),
  operation("memory", "Read memories and outstanding reviews.", {}, (s) => s.memoryData()),
  operation("cancel_task", "Cancel a task.", { id }, (s, a) => s.cancelTask(a.id), true),
  operation(
    "message",
    "Send a Console action to Conductor within the 16 KiB RPC request limit. Answer only on explicit user direction.",
    {
      action: z.enum(CONSOLE_MESSAGE_ACTIONS),
      ref: id.optional(),
      text: text.optional(),
      attachments: z
        .array(z.strictObject({ mime: z.string().max(80), data_base64: z.string().max(16000) }))
        .max(4)
        .optional(),
    },
    async (s, a, env) => {
      const result = await s.postMessage(a);
      const send = relayPowerSend(env);
      if (send) await reviveConductorIfDown(env.DB, send).catch(() => undefined);
      return result;
    },
    true,
  ),
  operation("unanswer", "Undo a Console answer.", { ref: id }, (s, a) => s.unanswer(a.ref), true),
  operation(
    "conductor_power",
    "Start or stop Conductor.",
    { action: z.enum(["start", "stop"]) },
    (s, a) => s.conductorPower(a.action),
    true,
  ),
  operation(
    "reminder",
    "Set a reminder to now or an ISO timestamp. Pass null to clear.",
    { ...agenda, at: z.union([z.literal("now"), z.string().datetime()]).nullable() },
    (s, { at, ...a }) =>
      s.changeAgenda(at === null ? { ...a, action: "clear" } : { ...a, at, action: "remind" }),
    true,
  ),
  operation(
    "delete_agenda",
    "Delete a versioned reminder.",
    { ...agenda, status: z.enum(["open", "done"]) },
    (s, a) => s.changeAgenda({ ...a, action: "delete" }),
    true,
  ),
  operation(
    "project_label",
    "Update the project label.",
    { id, emoji: z.string().max(40).nullable(), display_name: z.string().max(200).nullable() },
    (s, { id, ...a }) => s.updateProjectLabel(id, a),
    true,
  ),
  operation(
    "project_hidden",
    "Hide or show a project.",
    { id, hidden: z.boolean() },
    (s, a) => s.setProjectHidden(a.id, a.hidden),
    true,
  ),
  operation(
    "reorder",
    "Save display or priority order.",
    { resource: z.enum(["projects", "agents", "providers", "hosts"]), ids },
    (s, a) =>
      ({
        projects: s.reorderProjects,
        agents: s.reorderAgents,
        providers: s.reorderProviders,
        hosts: s.reorderHosts,
      })[a.resource](a.ids),
    true,
  ),
  operation(
    "agent_settings",
    "Set agent availability and concurrency.",
    settings,
    (s, { id, ...a }) => s.updateAgentSettings(id, a),
    true,
  ),
  operation(
    "primary_agent",
    "Select the primary agent.",
    { id },
    (s, a) => s.updateAgentSettings(a.id, { is_primary: true }),
    true,
  ),
  operation(
    "host_settings",
    "Set host availability and concurrency.",
    settings,
    (s, { id, ...a }) => s.updateHostSettings(id, a),
    true,
  ),
  operation(
    "provider_settings",
    "Set provider availability and concurrency.",
    settings,
    (s, { id, ...a }) => s.updateProviderSettings(id, a),
    true,
  ),
  operation(
    "runner_settings",
    "Enable or disable a registered Runner.",
    { host: id, key_id: id, enabled: z.boolean() },
    (_, a, env) => changeRunner(env, a),
    true,
  ),
  operation(
    "workspace",
    "Update a Runner working directory.",
    { host: id, project: id.nullable(), previous: text.nullable(), path: text.nullable() },
    async (_, a, env) => {
      const result = await changeWorkspace(env.DB, a);
      await notifyConsoleView(env);
      return result;
    },
    true,
  ),
  operation("organize", "Run memory organization now.", {}, (s) => s.runDreaming(), true),
  operation(
    "organizer_settings",
    "Assign the memory organizer.",
    { agent_id: id.nullable(), provider_id: id.nullable(), host_id: id.nullable() },
    (s, a) => s.updateOrganizerSettings(a),
    true,
  ),
  operation(
    "add_memory",
    "Save a memory for a project or global scope.",
    { content: text, kind: z.enum(["decision", "fact", "lesson", "preference"]), scope: id },
    (s, a) => s.addMemory(a),
    true,
  ),
  operation("delete_memory", "Remove a memory.", { id }, (s, a) => s.deleteMemory(a.id), true),
  operation(
    "memory_instruction",
    "Request a change to a memory.",
    { id, text },
    (s, a) => s.memoryInstruction(a.id, a.text),
    true,
  ),
  operation(
    "memory_review",
    "Record a decision on a memory review.",
    { id, choice: text, instruction: text.optional(), selected_ids: ids.optional() },
    (s, { id, ...a }) => s.answerMemoryReview(id, a),
    true,
  ),
];

export const consoleToolNames = operations.map((op) => op.name);

export function consoleTools(principal: McpPrincipal) {
  return operations
    .filter((op) => principal.console_tools?.includes(op.name))
    .map((op) => op.definition());
}

export async function callConsoleTool(
  env: Env,
  principal: McpPrincipal,
  name: string,
  args: unknown,
) {
  const op = operations.find((o) => o.name === name);
  if (!op || !principal.console_tools?.includes(name))
    throw new ApiError("forbidden", "Console operation is not permitted");
  const send = relayPowerSend(env);
  const service = createConsoleService(env.DB, {
    runners: () => readyRunners(env),
    waitInbox: env.CONSOLE_INBOX ? (ms) => consoleInboxClient(env).wait(ms, "view") : undefined,
    notifyInbox: env.CONSOLE_INBOX ? () => consoleInboxClient(env).notify() : undefined,
    conductorPower: send ? (action) => requestConductorPower(env.DB, action, send) : undefined,
    scheduleTaskEvent: env.scheduleTaskEvent,
  });
  return { data: await op.invoke(service, args, env) };
}
