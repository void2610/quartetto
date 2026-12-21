import { randomUUID } from "node:crypto";
import { RUNNER_KINDS } from "@quartetto/core/pure/worker-profile";
import { expect } from "vitest";
import { sha256Hex } from "../src/auth.js";
import type { Env } from "../src/env.js";
import { externalStartId } from "../src/external-clients.js";
import { mcpRpc } from "../src/mcp-events.js";
import { admitExternalStarts } from "../src/routes/starts.js";

const client = "runner-tests";
const token = "X".repeat(43);

interface Work {
  project_id: string;
  request_id?: string;
  goal: string;
  acceptance: string[];
  kind?: string;
  provider_id?: string;
  host_id?: string;
  branch?: string;
}

type Binding = {
  task_id: string;
  creation_request_id: string;
  original_task_title: string;
};

type Assignment =
  | { create: true }
  | { task: Binding }
  | { reuse: { request_id: string; read: () => Promise<Record<string, unknown>> } };

export async function startOnMcp(env: Env, work: Work, assignment?: Assignment) {
  const projects = [work.project_id];
  const expires_at = new Date(Date.now() + 3600000).toISOString();
  const runtime = {
    ...env,
    MCP_ENABLED: "1",
    MCP_EVENTS_OAUTH: undefined,
    MCP_EVENTS_CLIENTS: JSON.stringify([
      ...JSON.parse(env.MCP_EVENTS_CLIENTS ?? "[]").filter(
        (entry: { id: string }) => entry.id !== "fixture",
      ),
      {
        id: "fixture",
        token_sha256: await sha256Hex(token),
        projects,
        start_client_id: client,
        existing_task_start_projects: projects,
        task_write_projects: projects,
        console_tools: ["console_reopen_task"],
        run_permissions: ["read", "instruct", "control", "reuse"],
        expires_at,
      },
    ]),
    EXTERNAL_START_CLIENTS: JSON.stringify([
      {
        id: client,
        projects,
        kinds: RUNNER_KINDS,
        expires_at,
      },
    ]),
  };
  const target = { project_id: work.project_id, request_id: work.request_id ?? randomUUID() };
  const invoke = async (name: string, args: Record<string, unknown> = {}) => {
    const response = await mcpRpc(
      new Request("https://test.example.com/mcp", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: name.startsWith("console_") ? args : { ...target, ...args } },
        }),
      }),
      runtime,
    );
    const body = (await response.json()) as {
      error?: unknown;
      result?: { structuredContent: Record<string, unknown> };
    };
    expect(body.error, name).toBeUndefined();
    expect(body.result?.structuredContent, name).toBeDefined();
    if (!body.result) throw new Error(name);
    return body.result.structuredContent;
  };
  const request = { ...work, ...target, kind: work.kind ?? "codex" };
  let binding: Binding | undefined;
  if (assignment) {
    // The Runner revalidates authority against the same configuration on claim.
    env.MCP_ENABLED = "1";
    env.MCP_EVENTS_CLIENTS = runtime.MCP_EVENTS_CLIENTS;
    env.EXTERNAL_START_CLIENTS = runtime.EXTERNAL_START_CLIENTS;
    if ("task" in assignment) binding = assignment.task;
    else {
      const creation_request_id = randomUUID();
      const { task_id } = await invoke("create_task", {
        request_id: creation_request_id,
        title: work.goal,
      });
      binding = { task_id: String(task_id), creation_request_id, original_task_title: work.goal };
    }
    const row = await env.DB.prepare("SELECT updated_at FROM tasks WHERE id=?")
      .bind(binding.task_id)
      .first();
    const args = { ...request, ...binding, expected_updated_at: row?.updated_at };
    if ("reuse" in assignment) {
      const source = await assignment.reuse.read();
      await invoke("reuse_worker_run", {
        ...args,
        source_request_id: assignment.reuse.request_id,
        source_lease_id: source.lease_id,
        source_version: source.version,
      });
    } else await invoke("submit_worker_start_for_task", args);
  } else await invoke("submit_worker_start", request);
  await admitExternalStarts(runtime, false);
  const receipt = await invoke("get_worker_start");
  expect(receipt.status, JSON.stringify(receipt)).toBe("accepted");
  const key = await externalStartId(client, target.request_id);
  const read = async () => invoke("get_worker_run");
  const fence = async () => {
    const row = await read();
    return { lease_id: row.lease_id, expected_version: row.version };
  };
  return {
    key,
    request_id: target.request_id,
    binding,
    task_id: receipt.task_id as string,
    receipt: async () => invoke("get_worker_start"),
    read,
    reopen: async (expected_updated_at: string) =>
      invoke("console_reopen_task", { id: receipt.task_id, expected_updated_at }),
    send: async (text: string, instruction_id: string) =>
      invoke("queue_worker_instruction", { ...(await fence()), instruction_id, text }),
    control: async (
      action: "cancel" | "close" | "interrupt" | "set_branch" | "reconnect",
      branch?: string,
    ) => invoke("control_worker_run", { ...(await fence()), action, branch }),
  };
}
