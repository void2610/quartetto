import { describe, expect, it } from "vitest";
import type { HttpFetch } from "../src/caps.js";
import { HubRequestError, hubRequest } from "../src/hub-client.js";
import { HUB_TOOLS, hubToolSpecs, runHubTool, toToolResult } from "../src/tools.js";

const jsonResponse = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: {},
  text: JSON.stringify(body),
});

function fakeFetch(
  impl: (url: string, init?: { headers?: Record<string, string> }) => Promise<unknown>,
): HttpFetch {
  return impl as unknown as HttpFetch;
}

describe("hub-client (7.4)", () => {
  it("GET はクエリを付け、JSON を返す", async () => {
    let seenUrl = "";
    const fetch = fakeFetch(async (url: string) => {
      seenUrl = url;
      return jsonResponse(200, { items: [] });
    });
    const out = await hubRequest(fetch, "https://hub.example", "GET", "/v1/tasks", {
      query: { status: "open", q: undefined },
    });
    expect(out).toEqual({ items: [] });
    expect(seenUrl).toBe("https://hub.example/v1/tasks?status=open");
  });

  it("Hub のエラーは code つきで投げる (TL-01)", async () => {
    const fetch = fakeFetch(async () =>
      jsonResponse(409, { error: { code: "capacity_exceeded", message: "full" } }),
    );
    await expect(
      hubRequest(fetch, "https://hub.example", "POST", "/v1/leases", { body: {} }),
    ).rejects.toMatchObject({
      code: "capacity_exceeded",
    });
  });

  it("接続できないときは hub_unreachable", async () => {
    const fetch = fakeFetch(async () => {
      throw new Error("network down");
    });
    await expect(
      hubRequest(fetch, "https://hub.example", "GET", "/v1/summary"),
    ).rejects.toMatchObject({
      code: "hub_unreachable",
    });
    expect(toToolResult(new HubRequestError(0, "hub_unreachable", "x"))).toEqual({
      error: { code: "hub_unreachable", message: "x" },
    });
  });
});

describe("Hub ツールの定義と実行 (7.4)", () => {
  it("全ツールの定義が登録用に返る", () => {
    const defs = hubToolSpecs();
    expect(defs.length).toBe(HUB_TOOLS.length);
    expect(defs.map((d) => d.name)).toContain("qt_executor_put");
    expect(defs.every((d) => d.inputSchema !== undefined)).toBe(true);
  });

  it("qt_task_create は POST に Idempotency-Key を付ける (TL-02)", async () => {
    let seenHeaders: Record<string, string> = {};
    const fetch = fakeFetch(async (_url: string, init?: { headers?: Record<string, string> }) => {
      seenHeaders = init?.headers ?? {};
      return jsonResponse(201, { id: "tsk_0123456789abcdef" });
    });
    const out = await runHubTool(
      fetch,
      "https://hub.example",
      "qt_task_create",
      { title: "x" },
      "tu_1",
    );
    expect(out).toEqual({ id: "tsk_0123456789abcdef" });
    expect(seenHeaders["Idempotency-Key"]).toBe("tu_1");
  });

  it("入力が壊れていれば Hub を呼ばずに validation_failed", async () => {
    let called = false;
    const fetch = fakeFetch(async () => {
      called = true;
      return jsonResponse(200, {});
    });
    const out = (await runHubTool(fetch, "https://hub.example", "qt_task_create", {})) as {
      error: { code: string };
    };
    expect(out.error.code).toBe("validation_failed");
    expect(called).toBe(false);
  });
});
