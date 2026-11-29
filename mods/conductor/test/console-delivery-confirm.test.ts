import { beforeEach, describe, expect, it } from "vitest";
import type { Caps, HubFetch } from "../src/caps.js";
import {
  MAX_DELIVERY_ATTEMPTS,
  REDELIVER_AFTER_MS,
  confirmAndRedeliver,
  deliverConsoleMessage,
} from "../src/console-wait.js";
import { state } from "../src/state.js";

interface Call {
  url: string;
  method: string;
  body: Record<string, unknown>;
}

function fakeFetch(): { fetch: HubFetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetch = (async (url: string, init?: { method?: string; body?: string }) => {
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {},
    });
    const body = url.includes("/pick") ? { picked_at: "2026-11-29T12:00:00.000Z" } : {};
    return { ok: true, status: 200, text: JSON.stringify(body) };
  }) as unknown as HubFetch;
  return { fetch, calls };
}

function fakeCaps(options: {
  submit?: (text: string) => Promise<unknown>;
  recent?: () => { role: string; text: string }[];
}): { caps: Caps; submitted: string[]; logs: string[]; calls: Call[] } {
  const { fetch, calls } = fakeFetch();
  const submitted: string[] = [];
  const logs: string[] = [];
  const caps = {
    fetch,
    promptSubmit: async (text: string) => {
      submitted.push(text);
      return options.submit ? options.submit(text) : { text };
    },
    processRun: async (argv: string[]) => {
      // sh -c '...' sh <行>
      if (argv[0] === "sh") logs.push(argv[4] ?? "");
      return { stdout: "", stderr: "", exitCode: 0 };
    },
    recentMessages: async () => (options.recent ? options.recent() : []),
  } as unknown as Caps;
  return { caps, submitted, logs, calls };
}

const msg = { id: "con_0123456789abcdef", action: "note", ref: null, text: "無視すんな" };

describe("届いたかを確かめて渡し直す (FIX-63)", () => {
  beforeEach(() => {
    state.pendingDeliveries = {};
  });

  it("会話に現れたら控えから消し、渡し直さない", async () => {
    let inSession = false;
    const { caps, submitted } = fakeCaps({
      recent: () =>
        inSession
          ? [{ role: "user", text: `[qt-wake] 人間（Console・${msg.id}）から：note 無視すんな` }]
          : [],
    });
    const t0 = 1_000_000;
    expect(await deliverConsoleMessage(caps, "https://hub.example", msg, t0)).toBe(true);
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toContain(msg.id);
    inSession = true;
    const out = await confirmAndRedeliver(caps, "https://hub.example", t0 + REDELIVER_AFTER_MS + 1);
    expect(out).toEqual({ confirmed: 1, resent: 0, gaveUp: 0 });
    expect(state.pendingDeliveries[msg.id]).toBeUndefined();
    expect(submitted).toHaveLength(1);
  });

  it("渡しても会話に現れなければ、時間を置いて同じ文で渡し直す", async () => {
    const { caps, submitted } = fakeCaps({});
    const t0 = 2_000_000;
    await deliverConsoleMessage(caps, "https://hub.example", msg, t0);
    // まだ時間が来ていなければ渡し直さない
    expect((await confirmAndRedeliver(caps, "https://hub.example", t0 + 1_000)).resent).toBe(0);
    const out = await confirmAndRedeliver(caps, "https://hub.example", t0 + REDELIVER_AFTER_MS);
    expect(out.resent).toBe(1);
    expect(submitted).toHaveLength(2);
    expect(submitted[1]).toBe(submitted[0]);
    expect(state.pendingDeliveries[msg.id]?.attempts).toBe(2);
  });

  it("上限まで渡しても現れなければ諦め、Hub に記録する", async () => {
    const { caps, submitted, calls, logs } = fakeCaps({});
    let now = 3_000_000;
    await deliverConsoleMessage(caps, "https://hub.example", msg, now);
    for (let i = 1; i < MAX_DELIVERY_ATTEMPTS; i++) {
      now += REDELIVER_AFTER_MS;
      await confirmAndRedeliver(caps, "https://hub.example", now);
    }
    expect(submitted).toHaveLength(MAX_DELIVERY_ATTEMPTS);
    now += REDELIVER_AFTER_MS;
    const out = await confirmAndRedeliver(caps, "https://hub.example", now);
    expect(out.gaveUp).toBe(1);
    expect(state.pendingDeliveries[msg.id]).toBeUndefined();
    const failed = calls.find((c) => c.url.endsWith("/v1/events"));
    expect(failed?.body.type).toBe("console.delivery_failed");
    expect(logs.some((l) => l.includes("gave_up"))).toBe(true);
  });

  it("$.prompt.submit の drop と例外を記録に残す", async () => {
    const dropped = fakeCaps({ submit: async () => ({ drop: "hook が落とした" }) });
    await deliverConsoleMessage(dropped.caps, "https://hub.example", msg, 4_000_000);
    expect(dropped.logs.some((l) => l.includes("drop: hook が落とした"))).toBe(true);
    state.pendingDeliveries = {};
    const thrown = fakeCaps({
      submit: async () => {
        throw new Error("session closed");
      },
    });
    await deliverConsoleMessage(thrown.caps, "https://hub.example", msg, 5_000_000);
    expect(thrown.logs.some((l) => l.includes("error: Error: session closed"))).toBe(true);
    // 渡せなかった伝言も控えに残り、見回りで渡し直せる
    expect(state.pendingDeliveries[msg.id]).toBeDefined();
  });

  it("直近の発言が読めない環境では何もしない (二重に渡さない)", async () => {
    const { caps, submitted } = fakeCaps({});
    const t0 = 6_000_000;
    await deliverConsoleMessage(caps, "https://hub.example", msg, t0);
    const noRead = { ...caps, recentMessages: undefined } as Caps;
    const out = await confirmAndRedeliver(
      noRead,
      "https://hub.example",
      t0 + REDELIVER_AFTER_MS * 3,
    );
    expect(out).toEqual({ confirmed: 0, resent: 0, gaveUp: 0 });
    expect(submitted).toHaveLength(1);
  });
});
