import { describe, expect, it } from "vitest";
import { runConsoleSmoke, smokeFailureLine } from "../src/smoke.js";

const BASE = "https://console.example";

function fakeFetch(routes: Record<string, { status: number; body: string }>) {
  return async (url: string) => {
    const path = url.slice(BASE.length);
    const route = routes[path] ?? { status: 404, body: "not found" };
    return { status: route.status, text: async () => route.body };
  };
}

const snapshotBody = JSON.stringify({
  hosts: [{ id: "mac-a" }],
  agents: [],
  pools: [],
  leases: [],
  events: [],
  agenda: [{ id: "a1" }],
  tasks: [{ id: "tsk_1" }],
});

describe("デプロイ後のスモーク (runConsoleSmoke)", () => {
  it("snapshot・マシン・判断待ち・タスク詳細が 200 なら ok", async () => {
    const result = await runConsoleSmoke({
      baseUrl: BASE,
      fetchFn: fakeFetch({
        "/api/snapshot": { status: 200, body: snapshotBody },
        "/api/tasks/tsk_1": { status: 200, body: JSON.stringify({ task: { id: "tsk_1" } }) },
      }),
    });
    expect(result.ok).toBe(true);
    expect(result.checks.map((c) => c.name)).toEqual([
      "snapshot",
      "hosts (マシン)",
      "agents (AI)",
      "pools (利用枠)",
      "leases (稼働状況)",
      "events (履歴)",
      "tasks (タスク)",
      "agenda (判断待ち)",
      "task detail (タスク詳細)",
    ]);
    expect(result.checks.find((c) => c.name.startsWith("task detail"))?.url).toBe(
      `${BASE}/api/tasks/tsk_1`,
    );
  });

  it("snapshot が 400 なら失敗に URL と応答の先頭200字が入る", async () => {
    const body = `{"error":"D1_ERROR: too many SQL variables ${"x".repeat(300)}"}`;
    const result = await runConsoleSmoke({
      baseUrl: BASE,
      fetchFn: fakeFetch({ "/api/snapshot": { status: 400, body } }),
    });
    expect(result.ok).toBe(false);
    const first = result.failures[0];
    expect(first?.url).toBe(`${BASE}/api/snapshot`);
    expect(first?.status).toBe(400);
    expect(first?.bodyHead).toHaveLength(200);
    expect(smokeFailureLine(first as never)).toContain(`${BASE}/api/snapshot -> 400`);
  });

  it("タスク詳細だけ 400 でも落ちる", async () => {
    const result = await runConsoleSmoke({
      baseUrl: BASE,
      fetchFn: fakeFetch({
        "/api/snapshot": { status: 200, body: snapshotBody },
        "/api/tasks/tsk_1": { status: 400, body: "bad detail" },
      }),
    });
    expect(result.ok).toBe(false);
    expect(result.failures.map((f) => f.name)).toEqual(["task detail (タスク詳細)"]);
  });

  it("snapshot にマシンの配列が無ければ落ちる", async () => {
    const result = await runConsoleSmoke({
      baseUrl: BASE,
      fetchFn: fakeFetch({
        "/api/snapshot": { status: 200, body: JSON.stringify({ agenda: [], tasks: [] }) },
      }),
    });
    expect(result.ok).toBe(false);
    expect(result.failures.map((f) => f.name)).toContain("hosts (マシン)");
  });

  it("新規の Hub の空の一覧は正常で、タスク詳細だけ省略する", async () => {
    const result = await runConsoleSmoke({
      baseUrl: BASE,
      fetchFn: fakeFetch({
        "/api/snapshot": {
          status: 200,
          body: JSON.stringify({ ...JSON.parse(snapshotBody), tasks: [] }),
        },
      }),
    });
    expect(result.ok).toBe(true);
  });

  it("届かなければ status 0 で落ちる", async () => {
    const result = await runConsoleSmoke({
      baseUrl: BASE,
      fetchFn: async () => {
        throw new Error("connection refused");
      },
    });
    expect(result.ok).toBe(false);
    expect(result.failures[0]?.status).toBe(0);
    expect(result.failures[0]?.bodyHead).toContain("connection refused");
  });
});
