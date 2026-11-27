import type { Dollar } from "claude-code";
import { describe, expect, it } from "vitest";
import { initEventCursor, wakeTick } from "../src/wake.js";

interface Route {
  match: (url: string, method: string) => boolean;
  respond: (url: string, init?: { body?: string }) => unknown;
}

function fakeDollar(routes: Route[]): {
  $: Dollar;
  submitted: string[];
  appended: string[];
  notified: string[];
  posted: { url: string; body: Record<string, unknown> }[];
} {
  const submitted: string[] = [];
  const appended: string[] = [];
  const notified: string[] = [];
  const posted: { url: string; body: Record<string, unknown> }[] = [];
  const $ = {
    state: {
      mode: "think",
      grants: [],
      eventCursor: "0",
      wakeLog: [],
      contextCache: null,
      execStatusCache: {},
      pendingUtterances: [],
      summaryCache: null,
      prRework: {},
      questionNotified: 0,
    },
    http: {
      fetch: async (url: string, init?: { method?: string; body?: string }) => {
        const method = init?.method ?? "GET";
        if (method === "POST") {
          posted.push({ url, body: JSON.parse(init?.body ?? "{}") as Record<string, unknown> });
        }
        const route = routes.find((r) => r.match(url, method));
        const body = route ? route.respond(url, init) : {};
        return {
          ok: true,
          status: 200,
          json: async () => body,
          text: async () => JSON.stringify(body),
        };
      },
    },
    prompt: { submit: (text: string) => submitted.push(text) },
    session: { append: (entry: { text: string }) => appended.push(entry.text) },
    ui: {
      toast: () => undefined,
      notify: (m: string) => notified.push(m),
      status: () => undefined,
      open: () => undefined,
    },
    clock: { every: () => undefined, after: () => undefined, sleep: async () => undefined },
    model: { complete: async () => "{}" },
    tool: { register: () => undefined, call: async () => null },
    fs: { stat: async () => ({ realPath: "" }) },
    process: { run: async () => ({ code: 0, stdout: "", stderr: "" }) },
  } as unknown as Dollar;
  return { $, submitted, appended, notified, posted };
}

const emptyRoutes: Route[] = [
  { match: (u, m) => u.includes("/v1/events") && m === "GET", respond: () => ({ items: [] }) },
  {
    match: (u) => u.includes("/v1/summary"),
    respond: () => ({
      tasks_by_status: {},
      active_leases: [],
      prs_needing_attention: [],
      agenda: { open_questions: 0, due: [] },
      pools: [],
    }),
  },
];

describe("起床ループ (7.7)", () => {
  it("cursor は最新の seq に初期化される (WK-02)", async () => {
    const { $ } = fakeDollar([
      {
        match: (u, m) => u.includes("/v1/events") && m === "GET",
        respond: () => ({
          items: [{ seq: 41, type: "x", task_id: null, lease_id: null, payload: {} }],
        }),
      },
    ]);
    await initEventCursor($, "https://hub.example");
    expect($.state.eventCursor).toBe("41");
  });

  it("Worker が needs_input になったら [qt-wake] で起こし、2回目は起こさない (WK-04, WK-05)", async () => {
    const event = {
      seq: 5,
      type: "worker.status",
      task_id: null,
      lease_id: "lse_0123456789abcdef",
      payload: { state: "needs_input" },
    };
    let served = false;
    const { $, submitted, appended } = fakeDollar([
      {
        match: (u, m) => u.includes("/v1/events") && m === "GET",
        respond: () => {
          if (served) return { items: [] };
          served = true;
          return { items: [event] };
        },
      },
      ...emptyRoutes.slice(1),
    ]);
    const now = new Date("2026-11-27T00:00:00.000Z");
    const first = await wakeTick($, "https://hub.example", {}, now);
    expect(first.woke).toBe(true);
    expect(submitted[0]).toContain("[qt-wake]");
    expect(appended.length).toBe(1);
    expect($.state.eventCursor).toBe("5");
    const second = await wakeTick($, "https://hub.example", {}, now);
    expect(second.woke).toBe(false);
    expect(submitted.length).toBe(1);
  });

  it("新しい question_to_human は通知する (WK-06)", async () => {
    const { $, notified } = fakeDollar([
      emptyRoutes[0] as Route,
      {
        match: (u) => u.includes("/v1/summary"),
        respond: () => ({
          tasks_by_status: {},
          active_leases: [],
          prs_needing_attention: [],
          agenda: { open_questions: 1, due: [] },
          pools: [],
        }),
      },
    ]);
    const result = await wakeTick($, "https://hub.example");
    expect(result.notified).toBe(true);
    expect(notified.length).toBe(1);
  });

  it("積んでいた発言を再送する (UT-02)", async () => {
    const { $ } = fakeDollar(emptyRoutes);
    $.state.pendingUtterances = [{ session_id: "s1", text: "原文" }];
    const result = await wakeTick($, "https://hub.example");
    expect(result.resent).toBe(1);
    expect($.state.pendingUtterances).toEqual([]);
  });

  it("PR の差し戻しが3回を超えたら question_to_human を登録する (PR-05)", async () => {
    let seq = 0;
    const { $, posted } = fakeDollar([
      {
        match: (u, m) => u.includes("/v1/events") && m === "GET",
        respond: () => {
          seq += 1;
          return {
            items: [
              {
                seq,
                type: "artifact",
                task_id: null,
                lease_id: null,
                payload: { kind: "pr", ref: "sample-team/demo#7", to: "ci_failing" },
              },
            ],
          };
        },
      },
      ...emptyRoutes.slice(1),
    ]);
    const base = new Date("2026-11-27T00:00:00.000Z").getTime();
    for (let i = 0; i < 4; i++) {
      await wakeTick($, "https://hub.example", {}, new Date(base + i * 10 * 60_000));
    }
    const agendas = posted.filter((p) => p.url.includes("/v1/agenda"));
    expect(agendas.length).toBe(1);
    expect((agendas[0]?.body as { kind: string }).kind).toBe("question_to_human");
    expect($.state.prRework["sample-team/demo#7"]).toBe(4);
  });
});
