import { beforeAll, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { sha256Hex } from "../src/auth.js";
import { hasHumanOrigin } from "../src/worker-admission.js";
import { env } from "./runner-fixture.js";

const readKey = "r".repeat(43);
const writeKey = "w".repeat(43);
const otherKey = "q".repeat(43);
const onlyQuartetto = "z".repeat(43);
const app = createApp();
let auth: string;

beforeAll(async () => {
  auth = JSON.stringify(
    await Promise.all(
      [
        ["read", readKey, ["game", "quartetto"], undefined],
        ["write", writeKey, ["game", "quartetto"], ["game"]],
        ["other", otherKey, ["game"], ["game"]],
        ["outside", onlyQuartetto, ["quartetto"], ["game"]],
      ].map(async ([id, key, projects, task_write_projects]) => ({
        id,
        projects,
        task_write_projects,
        token_sha256: await sha256Hex(key as string),
        expires_at: new Date(Date.now() + 120_000).toISOString(),
      })),
    ),
  );
});
type Task = {
  task_id: string;
  project_id: string;
  status: string;
  created_at: string;
  updated_at: string;
};
type Payload = {
  result?: { structuredContent?: Task; isError?: boolean; tools?: { name: string }[] };
  error?: { code: number };
};
async function rpc(method: string, params: object, key = writeKey) {
  const response = await app.request(
    "/mcp",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    },
    { ...env, MCP_ENABLED: "1", MCP_EVENTS_CLIENTS: auth },
  );
  return response.json() as Promise<Payload>;
}
const tool = (name: string, args: object, key = writeKey) =>
  rpc("tools/call", { name, arguments: args }, key);
const base = (request_id: string, title = "Review example") => ({
  project_id: "game",
  request_id,
  title,
});
const aCreate = async (request_id: string) => {
  const data = (await tool("create_task", base(request_id))).result?.structuredContent;
  if (!data) throw new Error("creation not confirmed");
  return data;
};
const rename = (task: Task, request_id: string, title = "New title") => ({
  ...base(request_id, title),
  task_id: task.task_id,
  expected_updated_at: task.updated_at,
});

it("defaults to no task writes and checks both project grants", async () => {
  expect((await rpc("tools/list", {}, readKey)).result?.tools?.map((x) => x.name)).not.toContain(
    "create_task",
  );
  expect(
    (await rpc("tools/list", {}, onlyQuartetto)).result?.tools?.map((x) => x.name),
  ).not.toContain("update_task");
  expect((await rpc("tools/list", {}, writeKey)).result?.tools?.map((x) => x.name)).toContain(
    "create_task",
  );
  expect((await tool("create_task", base("denied"), readKey)).error?.code).toBe(-32001);
  expect(
    (await tool("create_task", { ...base("denied"), project_id: "quartetto" }, writeKey)).error
      ?.code,
  ).toBe(-32001);
  expect((await tool("create_task", base("denied"), onlyQuartetto)).error?.code).toBe(-32001);
  expect(
    (await tool("create_task", { ...base("no-forgery"), human_message_id: "con_0123456789abcdef" }))
      .error?.code,
  ).toBe(-32602);
});

it("creates one canonical open task across concurrent retries and never forges human origin", async () => {
  const request = base("create-same");
  const [a, b] = await Promise.all([tool("create_task", request), tool("create_task", request)]);
  expect(a.result?.structuredContent).toEqual(b.result?.structuredContent);
  expect(a.result?.structuredContent).toMatchObject({ project_id: "game", status: "open" });
  expect(a.result?.structuredContent).not.toHaveProperty("title");
  const task = a.result?.structuredContent;
  const row = await env.DB.prepare("SELECT * FROM tasks WHERE id=?")
    .bind(task?.task_id)
    .first<{ data: string; notes: string; status: string; parent_id: string | null }>();
  expect(row).toMatchObject({ data: "{}", notes: "", status: "open", parent_id: null });
  expect(await hasHumanOrigin(env.DB, "game", { data: {} })).toBe(false);
  expect((await tool("create_task", { ...request, title: "Another input" })).error?.code).toBe(
    -32009,
  );
  expect(
    (await tool("create_task", { ...request, title: "Different principal" }, otherKey)).result
      ?.structuredContent?.task_id,
  ).not.toBe(task?.task_id);
  const scopedCount = await env.DB.prepare(
    "SELECT count(*) FROM mcp_task_write_requests WHERE request_id='create-same'",
  ).first<number>("count(*)");
  expect(scopedCount).toBe(2);
});

it("atomically renames one open task and returns consistent retry results without changing status", async () => {
  const task = await aCreate("before-rename");
  const input = rename(task, "rename-race");
  const [a, b] = await Promise.all([tool("update_task", input), tool("update_task", input)]);
  expect(a.result?.structuredContent).toMatchObject({ task_id: task.task_id, status: "open" });
  expect(a.result?.structuredContent).toEqual(b.result?.structuredContent);
  expect(a.result?.structuredContent?.updated_at).not.toBe(task.updated_at);
  expect((await tool("update_task", { ...input, title: "Different input" })).error?.code).toBe(
    -32009,
  );
  expect((await tool("update_task", rename(task, "stale"))).error?.code).toBe(-32009);
  expect(
    await env.DB.prepare("SELECT title FROM tasks WHERE id=?").bind(task.task_id).first("title"),
  ).toBe("New title");
  expect((await tool("update_task", { ...input, project_id: "quartetto" })).error?.code).toBe(
    -32001,
  );
});

it("rejects status mutations, foreign rows, closed and already reserved tasks", async () => {
  const task = await aCreate("before-denials");
  const input = rename(task, "active-rename");
  expect((await tool("update_task", { ...input, status: "done" })).error?.code).toBe(-32602);
  expect((await tool("update_task", { ...input, task_id: "missing" })).result?.isError).toBe(true);
  await env.DB.prepare(
    "INSERT INTO worker_starts(request_id,task_id,input,status,created_at,updated_at) VALUES ('reserved',?,'{}','queued',?,?)",
  )
    .bind(task.task_id, task.created_at, task.updated_at)
    .run();
  expect((await tool("update_task", input)).error?.code).toBe(-32009);
  await env.DB.prepare("DELETE FROM worker_starts WHERE request_id='reserved'").run();
  await env.DB.prepare("UPDATE tasks SET status='done' WHERE id=?").bind(task.task_id).run();
  expect((await tool("update_task", input)).error?.code).toBe(-32009);
  expect(
    await env.DB.prepare("SELECT status FROM tasks WHERE id=?").bind(task.task_id).first("status"),
  ).toBe("done");
});
