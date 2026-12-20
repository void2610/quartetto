// Console API に操作を足すとこの表にも対応先が要る。実際の書き込みは D1 の結合テストで確認する。
import type { ConsoleApiShape } from "@quartetto/core/pure/console";
import type { RunnerConsole } from "@quartetto/core/pure/runner-setup";
import { expect, it, vi } from "vitest";
import type { Env } from "../src/env.js";
import { callConsoleTool, consoleToolNames } from "../src/mcp-console-tools.js";

vi.mock("../src/console-service.js", () => ({
  createConsoleService: () => new Proxy({}, { get: (_, method) => async () => method }),
  getConversation: async () => [],
  getConductorState: async () => "conductor",
}));
vi.mock("../src/runner-devices.js", () => ({
  runnerDevices: async () => "runnerDevices",
  changeRunner: async () => "changeRunner",
}));
vi.mock("../src/runner-invitations.js", () => ({ inviteRunner: async () => "inviteRunner" }));
vi.mock("../src/workspace-settings.js", () => ({ changeWorkspace: async () => "changeWorkspace" }));

const id = "fixture";
const settings = { id, enabled: true, max_concurrency: 1 };
const agenda = { id, updated_at: "2026-01-12T00:00:00.000Z" };
const order = (resource: string) => ["reorder", { resource, ids: [id] }] as const;
const cases = {
  summary: ["summary"],
  agenda: ["agenda"],
  agendaList: ["agenda_list", { status: "open" }],
  changeAgenda: ["reminder", { ...agenda, at: "now" }],
  tasks: ["tasks"],
  finishedTasks: ["finished_tasks", { project_id: null }],
  leases: ["leases"],
  prs: ["prs"],
  events: ["events"],
  projects: ["projects"],
  pools: ["pools"],
  agents: ["agents"],
  providers: ["providers"],
  hosts: ["hosts"],
  connectionKeys: ["connection_keys"],
  task: ["task", { id }],
  agent: ["agent", { id }],
  host: ["host", { id }],
  submitWorkerInstruction: [
    "worker_instruction",
    { request_id: id, task_id: id, lease_id: id, text: "test" },
  ],
  searchTasks: ["search_tasks", { query: "example" }],
  snapshot: ["snapshot"],
  conversationBefore: ["conversation", { before: { id, created_at: agenda.updated_at } }],
  postMessage: ["message", { action: "note", text: "example" }],
  unanswer: ["unanswer", { ref: id }],
  updateProjectLabel: ["project_label", { id, display_name: null, emoji: null }],
  reorderProjects: order("projects"),
  reorderAgents: order("agents"),
  reorderProviders: order("providers"),
  reorderHosts: order("hosts"),
  setProjectHidden: ["project_hidden", { id, hidden: false }],
  updateAgentSettings: ["agent_settings", settings],
  updateProviderSettings: ["provider_settings", settings],
  updateHostSettings: ["host_settings", settings],
  attachment: ["attachment", { id }],
  media: ["media", { id: "med_1234567890abcdef", offset: 0 }],
  waitForChange: ["wait", { timeout_ms: 1 }],
  memoryData: ["memory"],
  runDreaming: ["organize"],
  updateOrganizerSettings: [
    "organizer_settings",
    { agent_id: null, host_id: null, provider_id: null },
  ],
  answerMemoryReview: ["memory_review", { id, choice: "accept" }],
  memoryInstruction: ["memory_instruction", { id, text: "test" }],
  addMemory: ["add_memory", { content: "test", kind: "fact", scope: "global" }],
  deleteMemory: ["delete_memory", { id }],
  cancelTask: ["cancel_task", { id }],
  artifacts: ["artifacts", { group: "report" }],
  conductorPower: ["conductor_power", { action: "start" }],
  runnerDevices: ["runners"],
  changeRunner: ["runner_settings", { host: id, key_id: id, enabled: true }],
  inviteRunner: ["invite_runner", { host: id }],
  changeWorkspace: ["workspace", { host: id, project: id, previous: null, path: "~/src" }],
} satisfies Record<keyof (ConsoleApiShape & RunnerConsole), readonly [string, object?]>;

it("routes every Console method and rejects each tool without an explicit grant", async () => {
  const seen = new Set<string>();
  const env = {
    MEDIA_STORE: { getByName: () => ({ fetch: async () => new Response("abc", { status: 206 }) }) },
  } as unknown as Env;
  for (const [method, [name, args = {}]] of [
    ...Object.entries(cases),
    ["changeAgenda", ["delete_agenda", { ...agenda, status: "open" }]],
    ["updateAgentSettings", ["primary_agent", { id }]],
    ["conductor", ["conductor"]],
  ] as [string, readonly [string, object?]][]) {
    const tool = `console_${name}`;
    const owner = { id, projects: [id] };
    await expect(callConsoleTool(env, owner, tool, args)).rejects.toMatchObject({
      code: "forbidden",
    });
    const { data } = await callConsoleTool(env, { ...owner, console_tools: [tool] }, tool, args);
    if (method === "media") expect(data).toMatchObject({ data_base64: "YWJj" });
    else expect(data, tool).toBe(method);
    seen.add(tool);
  }
  expect(seen).toEqual(new Set(consoleToolNames));
});
