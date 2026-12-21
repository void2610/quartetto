import { beforeAll, expect, it } from "vitest";
import { sha256Hex } from "../src/auth.js";
import { consoleToolNames } from "../src/mcp-console-tools.js";
import { mcpRpc } from "../src/mcp-events.js";
import { call, env, input, runner } from "./runner-fixture.js";

const token = "a".repeat(43);
const expires_at = new Date(Date.now() + 3600000).toISOString();
const owner = async () => ({
  id: "console",
  projects: ["quartetto"],
  expires_at,
  token_sha256: await sha256Hex(token),
});
beforeAll(async () => {
  env.MCP_ENABLED = "1";
  env.MCP_EVENTS_CLIENTS = JSON.stringify([await owner()]);
});
async function rpc(method: string, params: object = {}) {
  const res = await mcpRpc(
    new Request("https://example.com/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    env,
  );
  return (await res.json()) as {
    result?: {
      tools: {
        name: string;
        inputSchema: { type: string };
        annotations: { readOnlyHint: boolean };
      }[];
      structuredContent: Record<string, unknown>;
    };
    error?: { code: number; data?: { code: string } };
  };
}
const tool = (name: string, args: object = {}) => rpc("tools/call", { name, arguments: args });
it("requires explicit Hub-wide grants per Console operation, including direct calls", async () => {
  expect(
    (await tool("console_reopen_task", { id: "x", expected_updated_at: new Date().toISOString() }))
      .error?.data?.code,
  ).toBe("forbidden");
  expect((await tool("console_tasks")).error?.data?.code).toBe("forbidden");
  env.MCP_EVENTS_CLIENTS = JSON.stringify([
    { ...(await owner()), console_tools: ["console_tasks"] },
  ]);
  expect((await tool("console_tasks")).result?.structuredContent.data).toEqual([]);
  expect((await tool("console_cancel_task", { id: "x" })).error?.data?.code).toBe("forbidden");
  expect((await tool("console_tasks", { unexpected: true })).error?.data?.code).toBe(
    "validation_failed",
  );
});
it("publishes callable strict schemas and delegates Console operations to D1", async () => {
  env.MCP_EVENTS_CLIENTS = JSON.stringify([
    { ...(await owner()), console_tools: consoleToolNames },
  ]);
  const tools =
    (await rpc("tools/list")).result?.tools.filter((t) => t.name.startsWith("console_")) ?? [];
  expect(tools.map((t) => t.name)).toEqual(consoleToolNames);
  expect(new Set(consoleToolNames).size).toBe(tools.length);
  for (const t of tools) expect(t.inputSchema.type).toBe("object");
  expect(tools.find((t) => t.name === "console_worker_instruction")?.annotations.readOnlyHint).toBe(
    false,
  );
  for (const name of [
    "summary",
    "projects",
    "agents",
    "providers",
    "hosts",
    "leases",
    "pools",
    "agenda",
    "memory",
    "events",
    "prs",
    "runners",
    "snapshot",
    "connection_keys",
  ]) {
    expect((await tool(`console_${name}`)).result?.structuredContent, name).toHaveProperty("data");
  }
  expect(
    (await tool("console_project_hidden", { id: "quartetto", hidden: true })).result
      ?.structuredContent.data,
  ).toEqual({ ok: true });
  expect((await tool("console_projects")).result?.structuredContent.data).toContainEqual(
    expect.objectContaining({ id: "quartetto", hidden_at: expect.any(String) }),
  );
  expect(consoleToolNames).not.toContain("console_message");
  expect(consoleToolNames).not.toContain("console_conversation");
  expect((await tool("console_snapshot")).result?.structuredContent.data).not.toHaveProperty(
    "conversation",
  );
});
it("rechecks Bearer grants for existing tasks at intake and Runner polling", async () => {
  const member = {
    ...(await owner()),
    start_client_id: "client",
    task_write_projects: ["quartetto"],
    existing_task_start_projects: ["quartetto"],
    run_permissions: ["read", "reuse"],
  };
  env.EXTERNAL_START_CLIENTS = JSON.stringify([
    {
      id: "client",
      token_sha256: "b".repeat(64),
      projects: ["quartetto"],
      kinds: ["codex"],
      expires_at,
    },
  ]);
  env.MCP_EVENTS_CLIENTS = JSON.stringify([member]);
  expect((await rpc("tools/list")).result?.tools.map((t) => t.name)).toContain("reuse_worker_run");
  for (const revoke of [false, true]) {
    const request_id = revoke ? "revoked" : "allowed";
    const receipt = `create-${request_id}`;
    const task = (
      await tool("create_task", { project_id: "quartetto", request_id: receipt, title: "task" })
    ).result?.structuredContent;
    const arg = {
      ...input,
      request_id,
      kind: "codex",
      task_id: task?.task_id,
      expected_updated_at: task?.updated_at,
      original_task_title: "task",
      creation_request_id: receipt,
    };
    expect((await tool("submit_worker_start_for_task", arg)).result?.structuredContent.status).toBe(
      "pending",
    );
    if (revoke)
      env.MCP_EVENTS_CLIENTS = JSON.stringify([
        { ...member, existing_task_start_projects: undefined },
      ]);
    await call(`${runner}poll`, undefined, "relay");
    expect(
      (await tool("get_worker_start", { project_id: "quartetto", request_id })).result
        ?.structuredContent.status,
    ).toBe(revoke ? "refused" : "accepted");
  }
});

it("中断したタスクの同じ版は一度だけ未着手に戻し、Worker を起動しない", async () => {
  env.MCP_EVENTS_CLIENTS = JSON.stringify([
    { ...(await owner()), console_tools: ["console_reopen_task"] },
  ]);
  const { id, updated_at } = (await call("tasks", { project_id: "quartetto", title: "再開の確認" }))
    .body;
  const reopen = (version: string) =>
    tool("console_reopen_task", { id, expected_updated_at: version });
  expect((await reopen(updated_at)).error?.data?.code).toBe("stale_base");
  const lease = (
    await call("leases", {
      task_id: id,
      project_id: "quartetto",
      host_id: "mac-a",
      agent_id: "codex",
    })
  ).body;
  await call(`leases/${lease.id}/release`, { reason: "failed" });
  const stopped = (await call(`tasks/${id}`)).body;
  expect(stopped.status).toBe("interrupted");
  expect((await reopen("2001-01-01T00:00:00.000Z")).error?.data?.code).toBe("stale_base");
  const calls = await Promise.all([reopen(stopped.updated_at), reopen(stopped.updated_at)]);
  expect(calls.filter((c) => c.result?.structuredContent)).toHaveLength(1);
  expect(calls.filter((c) => c.error?.data?.code === "stale_base")).toHaveLength(1);
  expect((await call(`tasks/${id}`)).body.status).toBe("open");
  expect(
    await env.DB.prepare("SELECT 1 FROM worker_starts WHERE task_id=?").bind(id).first(),
  ).toBeNull();
  expect(
    await env.DB.prepare("SELECT count(*) n FROM events WHERE task_id=? AND type='task.reopened'")
      .bind(id)
      .first("n"),
  ).toBe(1);
});

it("MCP で見直し候補に回答し、修正待ちだけを対応済みにできる", async () => {
  const allowed = [
    "console_memory",
    "console_add_memory",
    "console_organize",
    "console_memory_review",
    "console_memory_instruction",
    "console_mark_memory_applied",
  ];
  env.MCP_EVENTS_CLIENTS = JSON.stringify([
    { ...(await owner()), console_tools: [...allowed, "console_conversation", "console_message"] },
  ]);
  const exposed = (await rpc("tools/list")).result?.tools
    .map((t) => t.name)
    .filter((t) => t.startsWith("console_"));
  expect(exposed?.sort()).toEqual([...allowed].sort());
  expect((await tool("console_message", { text: "old" })).error).toBeTruthy();
  const invoke = async (name: string, args: object = {}) =>
    (await tool(`console_${name}`, args)).result?.structuredContent.data;
  const add = async (content: string) =>
    (await invoke("add_memory", { kind: "decision", scope: "quartetto", content })) as {
      id: string;
    };
  const first = await add("マージは人間が行う");
  const second = await add("Worker がマージする");
  const load = async () =>
    (await invoke("memory")) as {
      reviews: { id: string; memory_ids: string[] }[];
      waiting: { id: string; memory_ids: string[] }[];
      memories: { id: string; content: string }[];
    };
  await invoke("organize");
  const review = (await load()).reviews.find((r) => r.memory_ids.includes(first.id));
  expect(review?.memory_ids).toContain(second.id);
  expect((await tool("console_mark_memory_applied", { id: review?.id })).error).toBeTruthy();
  await invoke("memory_review", { id: review?.id, choice: "keep" });
  await invoke("memory_instruction", { id: first.id, text: "修正内容を確認する" });
  const pending = (await load()).waiting.find((r) => r.memory_ids.includes(first.id));
  expect(pending).toBeTruthy();
  const id = pending?.id;
  const twice = await Promise.all([
    tool("console_mark_memory_applied", { id }),
    tool("console_mark_memory_applied", { id }),
  ]);
  expect(twice.filter((r) => r.result)).toHaveLength(1);
  const updated = await load();
  expect(updated.waiting.map((r) => r.id)).not.toContain(id);
  expect(updated.memories.find((m) => m.id === first.id)?.content).toBe("マージは人間が行う");
  expect(
    (
      await env.DB.prepare(
        "SELECT count(*) n FROM events WHERE type='memory_review.applied' AND json_extract(payload,'$.id')=?",
      )
        .bind(id)
        .first()
    )?.n,
  ).toBe(1);
});
