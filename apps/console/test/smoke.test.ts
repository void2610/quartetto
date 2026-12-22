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

const body = {
  machines: [{ id: "mac-a" }],
  agents: [],
  pools: [],
  providers: [],
  projects: [],
  service: { version: "abc" },
};
const routes = (status: { status: number; body: string }) =>
  fakeFetch({ "/api/status": status, "/api/refusals": { status: 200, body: "{}" } });

describe("デプロイ後のスモーク (runConsoleSmoke)", () => {
  it("マシン・AI・利用枠と Hub の版まで読めれば ok。空の Hub も正常とする", async () => {
    for (const machines of [body.machines, []]) {
      const result = await runConsoleSmoke({
        baseUrl: BASE,
        fetchFn: routes({ status: 200, body: JSON.stringify({ ...body, machines }) }),
      });
      expect(result.failures).toEqual([]);
      expect(result.ok).toBe(true);
    }
  });

  it("status が 400 なら失敗に URL と応答の先頭200字が入る", async () => {
    const error = `{"error":"D1_ERROR: too many SQL variables ${"x".repeat(300)}"}`;
    const result = await runConsoleSmoke({
      baseUrl: BASE,
      fetchFn: routes({ status: 400, body: error }),
    });
    expect(result.ok).toBe(false);
    const first = result.failures[0];
    expect(first?.bodyHead).toHaveLength(200);
    expect(smokeFailureLine(first as never)).toContain(`${BASE}/api/status -> 400`);
  });

  it("中身が欠けていれば、200 でも落ちる", async () => {
    const { machines: _, service: __, ...rest } = body;
    const result = await runConsoleSmoke({
      baseUrl: BASE,
      fetchFn: routes({ status: 200, body: JSON.stringify(rest) }),
    });
    expect(result.failures.map((f) => f.name)).toEqual(["machines (マシン)", "service (Hub の版)"]);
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
