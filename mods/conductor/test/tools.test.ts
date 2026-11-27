import type { Dollar } from "claude-code";
import { describe, expect, it } from "vitest";
import { HubRequestError, hubRequest } from "../src/hub-client.js";
import { HUB_TOOLS, registerHubTools, toToolResult } from "../src/tools.js";

function fakeDollar(fetchImpl: Dollar["http"]["fetch"]): {
  $: Dollar;
  registered: Map<
    string,
    (input: Record<string, unknown>, ctx?: { toolUseId?: string }) => Promise<unknown>
  >;
} {
  const registered = new Map();
  const $ = {
    state: {},
    http: { fetch: fetchImpl },
    tool: {
      register: (def: { name: string }, handler: never) => {
        registered.set(def.name, handler);
      },
      call: async () => null,
    },
    ui: { toast: () => undefined, notify: () => undefined, status: () => undefined },
    fs: { stat: async () => ({ realPath: "" }) },
    process: { run: async () => ({ code: 0, stdout: "", stderr: "" }) },
    session: { append: () => undefined },
  } as unknown as Dollar;
  return { $, registered };
}

const jsonResponse = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

describe("hub-client (7.4)", () => {
  it("GET はクエリを付け、JSON を返す", async () => {
    let seenUrl = "";
    const { $ } = fakeDollar(async (url: string) => {
      seenUrl = url;
      return jsonResponse(200, { items: [] }) as never;
    });
    const out = await hubRequest($, "https://hub.example", "GET", "/v1/tasks", {
      query: { status: "open", q: undefined },
    });
    expect(out).toEqual({ items: [] });
    expect(seenUrl).toBe("https://hub.example/v1/tasks?status=open");
  });

  it("Hub のエラーは code つきで投げる (TL-01)", async () => {
    const { $ } = fakeDollar(
      async () =>
        jsonResponse(409, { error: { code: "capacity_exceeded", message: "full" } }) as never,
    );
    await expect(
      hubRequest($, "https://hub.example", "POST", "/v1/leases", { body: {} }),
    ).rejects.toMatchObject({
      code: "capacity_exceeded",
    });
  });

  it("接続できないときは hub_unreachable", async () => {
    const { $ } = fakeDollar(async () => {
      throw new Error("network down");
    });
    await expect(hubRequest($, "https://hub.example", "GET", "/v1/summary")).rejects.toMatchObject({
      code: "hub_unreachable",
    });
    expect(toToolResult(new HubRequestError(0, "hub_unreachable", "x"))).toEqual({
      error: { code: "hub_unreachable", message: "x" },
    });
  });
});

describe("Hub ツールの登録 (7.4)", () => {
  it("全ツールが isDeferred: false で登録される", () => {
    const defs: { name: string; isDeferred?: boolean }[] = [];
    const { $ } = fakeDollar(async () => jsonResponse(200, {}) as never);
    const original = $.tool.register.bind($.tool);
    $.tool.register = (def, handler) => {
      defs.push(def);
      original(def, handler);
    };
    registerHubTools($, "https://hub.example");
    expect(defs.length).toBe(HUB_TOOLS.length);
    expect(defs.every((d) => d.isDeferred === false)).toBe(true);
    expect(defs.map((d) => d.name)).toContain("qt_executor_put");
  });

  it("qt_task_create は POST に Idempotency-Key を付ける (TL-02)", async () => {
    let seenHeaders: Record<string, string> = {};
    const { $, registered } = fakeDollar(
      async (_url: string, init?: { headers?: Record<string, string> }) => {
        seenHeaders = init?.headers ?? {};
        return jsonResponse(201, { id: "tsk_0123456789abcdef" }) as never;
      },
    );
    registerHubTools($, "https://hub.example");
    const handler = registered.get("qt_task_create");
    const out = await handler?.({ title: "x" }, { toolUseId: "tu_1" });
    expect(out).toEqual({ id: "tsk_0123456789abcdef" });
    expect(seenHeaders["Idempotency-Key"]).toBe("tu_1");
  });

  it("入力が壊れていれば Hub を呼ばずに validation_failed", async () => {
    let called = false;
    const { $, registered } = fakeDollar(async () => {
      called = true;
      return jsonResponse(200, {}) as never;
    });
    registerHubTools($, "https://hub.example");
    const handler = registered.get("qt_task_create");
    const out = (await handler?.({})) as { error: { code: string } };
    expect(out.error.code).toBe("validation_failed");
    expect(called).toBe(false);
  });
});
