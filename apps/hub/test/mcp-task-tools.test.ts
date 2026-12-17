import { beforeAll, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { sha256Hex } from "../src/auth.js";
import { env } from "./runner-fixture.js";

const bearer = "x".repeat(43);
const time = "2026-12-17T06:00:00.000Z";
const app = createApp();
let auth: string;

beforeAll(async () => {
  auth = JSON.stringify([
    {
      id: "metadata-test",
      token_sha256: await sha256Hex(bearer),
      projects: ["game", "quartetto", "archived"],
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    },
  ]);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO projects (id,name,status,created_at,updated_at) VALUES ('archived','hidden project','archived',?,?)",
    ).bind(time, time),
    env.DB.prepare(
      "INSERT INTO projects (id,name,status,created_at,updated_at) VALUES ('foreign','foreign project','active',?,?)",
    ).bind(time, time),
    ...[
      ["task_a", "game", "open"],
      ["task_b", "game", "open"],
      ["task_c", "game", "done"],
      ["task_foreign", "foreign", "in_progress"],
      ["task_archived", "archived", "open"],
      ["task_other", "quartetto", "open"],
    ].map(([id, project, state]) =>
      env.DB.prepare(
        "INSERT INTO tasks (id,project_id,title,status,notes,data,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
      ).bind(
        id,
        project,
        "DO_NOT_LEAK_TITLE",
        state,
        "DO_NOT_LEAK_NOTES",
        JSON.stringify({ human_message_id: "DO_NOT_LEAK_SOURCE", secret: "DO_NOT_LEAK_KEY" }),
        time,
        time,
      ),
    ),
  ]);
});
type Payload = {
  result?: {
    isError?: boolean;
    tools?: { name: string; annotations: { readOnlyHint?: boolean } }[];
    structuredContent?: {
      projects?: { project_id: string }[];
      tasks?: { task_id: string }[];
      agenda?: { agenda_id: string; task_id: string; due_at: string | null }[];
      next_cursor?: string | null;
    };
  };
  error?: { code: number };
};
async function rpc(method: string, params: object = {}, enabled = true, secret = bearer) {
  const res = await app.request(
    "/mcp",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    },
    { ...env, MCP_ENABLED: enabled ? "1" : undefined, MCP_EVENTS_CLIENTS: auth },
  );
  const text = await res.text();
  expect(text).not.toContain("DO_NOT_LEAK");
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Payload };
}
const tool = async (name: string, args: object = {}) =>
  (await rpc("tools/call", { name, arguments: args })).body;

it("lists metadata tools only with configured MCP authentication", async () => {
  expect((await rpc("tools/list", {}, false)).status).toBe(404);
  expect((await rpc("tools/list", {}, true, "invalid")).status).toBe(401);
  const { body } = await rpc("tools/list");
  expect(body.result?.tools?.map((x) => x.name)).toEqual([
    "get_task_status",
    "list_task_artifacts",
    "list_projects",
    "list_tasks",
    "get_task",
    "list_agenda",
  ]);
  expect(body.result?.tools?.every((x) => x.annotations.readOnlyHint)).toBe(true);
});

it("paginates only active authorized projects", async () => {
  const one = (await tool("list_projects", { limit: 1 })).result?.structuredContent;
  expect(one?.projects).toEqual([{ project_id: "game" }]);
  expect(one?.next_cursor).toEqual(expect.any(String));
  const two = (await tool("list_projects", { limit: 1, cursor: one?.next_cursor })).result
    ?.structuredContent;
  expect(two).toEqual({ projects: [{ project_id: "quartetto" }], next_cursor: null });
  expect((await tool("list_projects", { search: "secret" })).error?.code).toBe(-32602);
});

it("supports deterministic keyset paging of tied task timestamps and scoped cursors", async () => {
  const one = (await tool("list_tasks", { project_id: "game", status: "open", limit: 1 })).result
    ?.structuredContent;
  expect(one?.tasks?.map((x) => x.task_id)).toEqual(["task_b"]);
  expect(one?.next_cursor).toEqual(expect.any(String));
  const page = { project_id: "game", status: "open", limit: 1, cursor: one?.next_cursor };
  const two = (await tool("list_tasks", page)).result?.structuredContent;
  expect(two?.tasks?.map((x) => x.task_id)).toEqual(["task_a"]);
  expect(two?.next_cursor).toBeNull();
  expect((await tool("list_tasks", { ...page, project_id: "quartetto" })).error?.code).toBe(-32602);
  expect((await tool("list_tasks", { ...page, status: "done" })).error?.code).toBe(-32602);
  expect((await tool("list_tasks", { ...page, cursor: "garbage" })).error?.code).toBe(-32602);
  expect((await tool("list_tasks", { ...page, project_id: "foreign" })).error?.code).toBe(-32001);
});

it("denies cross-project and archived lookups and returns only permitted row metadata", async () => {
  const result = (await tool("get_task", { project_id: "game", task_id: "task_a" })).result
    ?.structuredContent;
  expect(result).toEqual({
    task_id: "task_a",
    project_id: "game",
    status: "open",
    created_at: time,
    updated_at: time,
  });
  const absent = await tool("get_task", { project_id: "game", task_id: "not_found" });
  const denied = await tool("get_task", { project_id: "game", task_id: "task_foreign" });
  expect(denied).toEqual(absent);
  expect(denied.result?.isError).toBe(true);
  expect(
    (await tool("get_task", { project_id: "foreign", task_id: "task_foreign" })).error?.code,
  ).toBe(-32001);
  expect((await tool("list_tasks", { project_id: "archived" })).error?.code).toBe(-32001);
  expect(
    (await tool("get_task", { project_id: "game", task_id: "task_a", include_notes: true })).error
      ?.code,
  ).toBe(-32602);
});

it("lists only directly linked agenda metadata with checked keyset paging and no mutations", async () => {
  await env.DB.batch(
    [
      ["agenda_1", "task_a", "followup", "open", time],
      ["agenda_2", "task_b", "followup", "open", time],
      ["agenda_3", "task_c", "question_to_human", "open", null],
      ["agenda_done", "task_a", "followup", "done", time],
      ["agenda_foreign", "task_foreign", "followup", "open", time],
      ["agenda_archived", "task_archived", "followup", "open", time],
      ["agenda_other", "task_other", "followup", "open", time],
      ["agenda_orphan", "task_missing", "followup", "open", time],
      ["agenda_conversation", "con_private", "waiting_on", "open", time],
      ["agenda_global", null, "followup", "open", time],
    ].map(([id, ref, kind, status, due]) =>
      env.DB.prepare(
        "INSERT INTO agenda (id,ref,kind,status,due_at,content,options,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
      ).bind(
        id,
        ref,
        kind,
        status,
        due,
        "DO_NOT_LEAK_AGENDA",
        '["DO_NOT_LEAK_OPTION"]',
        time,
        time,
      ),
    ),
  );
  const first = (await tool("list_agenda", { project_id: "game", limit: 1 })).result
    ?.structuredContent;
  expect(first?.agenda).toEqual([
    {
      agenda_id: "agenda_1",
      task_id: "task_a",
      project_id: "game",
      kind: "followup",
      status: "open",
      due_at: time,
      created_at: time,
      updated_at: time,
      resolved_at: null,
    },
  ]);
  expect(first?.next_cursor).toEqual(expect.any(String));
  const page = { project_id: "game", cursor: first?.next_cursor, limit: 1 };
  const second = (await tool("list_agenda", page)).result?.structuredContent;
  expect(second?.agenda?.map((x) => x.agenda_id)).toEqual(["agenda_2"]);
  const third = (await tool("list_agenda", { ...page, cursor: second?.next_cursor })).result
    ?.structuredContent;
  expect(third?.agenda?.map((x) => [x.agenda_id, x.due_at])).toEqual([["agenda_3", null]]);
  expect(third?.next_cursor).toBeNull();
  expect((await tool("list_agenda", { ...page, kind: "followup" })).error?.code).toBe(-32602);
  expect((await tool("list_agenda", { ...page, status: "done" })).error?.code).toBe(-32602);
  expect((await tool("list_agenda", { ...page, task_id: "task_a" })).error?.code).toBe(-32602);
  expect((await tool("list_agenda", { ...page, project_id: "quartetto" })).error?.code).toBe(
    -32602,
  );
  for (const project_id of ["foreign", "archived"])
    expect((await tool("list_agenda", { project_id })).error?.code).toBe(-32001);
  const exact = (
    await tool("list_agenda", { project_id: "game", task_id: "task_a", status: "done" })
  ).result?.structuredContent;
  expect(exact?.agenda?.map((x) => x.agenda_id)).toEqual(["agenda_done"]);
  const foreign = (await tool("list_agenda", { project_id: "game", task_id: "task_foreign" }))
    .result?.structuredContent;
  expect(foreign?.agenda).toEqual([]);
  expect((await tool("list_agenda", { project_id: "game", due_at: time })).error?.code).toBe(
    -32602,
  );
});
