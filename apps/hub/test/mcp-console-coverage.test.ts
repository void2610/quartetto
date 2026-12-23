// Console API に操作を足すとこの表にも対応先が要る。実際の書き込みは D1 の結合テストで確認する。
import type { ConsoleApiShape } from "@quartetto/core/pure/console";
import { expect, it, vi } from "vitest";
import type { Env } from "../src/env.js";
import { callConsoleTool, consoleToolNames } from "../src/mcp-console-tools.js";

vi.mock("../src/console-service.js", () => ({
  createConsoleService: () => new Proxy({}, { get: (_, method) => async () => method }),
}));
vi.mock("../src/runner-devices.js", () => ({
  runnerDevices: async () => "runnerDevices",
  changeRunner: async () => "changeRunner",
}));
vi.mock("../src/runner-invitations.js", () => ({ inviteRunner: async () => "inviteRunner" }));
vi.mock("../src/workspace-settings.js", () => ({ changeWorkspace: async () => "changeWorkspace" }));
vi.mock("../src/project-settings.js", () => ({
  updateProject: async () => "updateProject",
  createProject: async () => "createProject",
  archiveProject: async () => "archiveProject",
}));

const id = "fixture";
const settings = { id, enabled: true, max_concurrency: 1 };
const project = {
  display_name: null,
  emoji: null,
  branch_policy: { mode: "pr", base: "main" },
  default_requires: ["tool:unity"],
};
const order = (resource: string) => ["reorder", { resource, ids: [id] }] as const;
const cases = {
  summary: ["summary"],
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
  status: ["status"],
  refusals: ["refusals"],
  updateProjectLabel: ["project_label", { id, display_name: null, emoji: null }],
  reorderProjects: order("projects"),
  reorderAgents: order("agents"),
  reorderProviders: order("providers"),
  reorderHosts: order("hosts"),
  setProjectHidden: ["project_hidden", { id, hidden: false }],
  updateAgentSettings: ["agent_settings", settings],
  updateProviderSettings: ["provider_settings", settings],
  updateHostSettings: ["host_settings", settings],
  media: ["media", { id: "med_1234567890abcdef", offset: 0 }],
  waitForChange: ["wait", { timeout_ms: 1 }],
  reopenTask: ["reopen_task", { id, expected_updated_at: "2026-01-12T00:00:00.000Z" }],
  cancelTask: ["cancel_task", { id }],
  artifacts: ["artifacts", { group: "report" }],
  runnerDevices: ["runners"],
  changeRunner: ["runner_settings", { host: id, key_id: id, enabled: true }],
  inviteRunner: ["invite_runner", { host: id }],
  changeWorkspace: ["workspace", { host: id, project: id, previous: null, path: "~/src" }],
  updateProject: [
    "project_settings",
    {
      id,
      expected_updated_at: "2026-01-12T00:00:00.000Z",
      ...project,
      brief_rules: ["test"],
      shared_rules: [{ from: null, to: "test", projects: [id] }],
    },
  ],
  createProject: ["project_create", { repo: "example/fixture", ...project, rules_from: null }],
  archiveProject: ["project_archive", { id, archived: true }],
} satisfies Record<keyof ConsoleApiShape, readonly [string, object?]>;

it("routes every Console method and rejects each tool without an explicit grant", async () => {
  const seen = new Set<string>();
  const env = {
    MEDIA_STORE: { getByName: () => ({ fetch: async () => new Response("abc", { status: 206 }) }) },
  } as unknown as Env;
  for (const [method, [name, args = {}]] of [
    ...Object.entries(cases),
    ["updateAgentSettings", ["primary_agent", { id }]],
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
