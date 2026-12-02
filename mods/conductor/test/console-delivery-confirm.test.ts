import { beforeEach, describe, expect, it } from "vitest";
import type { Caps, HubFetch } from "../src/caps.js";
import {
  MAX_DELIVERY_ATTEMPTS,
  REDELIVER_AFTER_MS,
  confirmAndRedeliver,
  deliverConsoleMessage,
  deliveryMarkers,
  restorePending,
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
    const { caps, submitted, calls } = fakeCaps({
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
    expect(calls.some((c) => c.url.endsWith(`/v1/console/messages/${msg.id}/delivered`))).toBe(
      true,
    );
  });

  it("調べ物の出力に id が出ただけでは、届いたとみなさない", async () => {
    const { caps, submitted } = fakeCaps({
      recent: () => [{ role: "user", text: `message ${msg.id} picked 2026-11-29 無視すんな` }],
    });
    const t0 = 1_500_000;
    await deliverConsoleMessage(caps, "https://hub.example", msg, t0);
    const out = await confirmAndRedeliver(caps, "https://hub.example", t0 + REDELIVER_AFTER_MS);
    expect(out.confirmed).toBe(0);
    expect(out.resent).toBe(1);
    expect(submitted).toHaveLength(2);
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
    expect(
      calls.some((c) => c.url.endsWith(`/v1/console/messages/${msg.id}/delivery-failed`)),
    ).toBe(true);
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

  it("FIX-69: 止められたセッションに落とされたら、人間の言葉として渡し直す", async () => {
    const asUser: string[] = [];
    const { caps, logs } = fakeCaps({
      submit: async () => ({ drop: "the session was stopped and nobody has sent input since" }),
    });
    const withAsUser = {
      ...caps,
      promptSubmitAsUser: async (text: string) => {
        asUser.push(text);
        return { text };
      },
    } as Caps;
    await deliverConsoleMessage(withAsUser, "https://hub.example", msg, 7_000_000);
    expect(asUser).toHaveLength(1);
    expect(logs.some((l) => l.includes("asUser submitted"))).toBe(true);
  });

  it("FIX-69: ターンの途中は渡し直さない (会話に入るのを待っている)", async () => {
    const { caps, submitted } = fakeCaps({});
    const t0 = 8_000_000;
    await deliverConsoleMessage(caps, "https://hub.example", msg, t0);
    state.conductorWorking = true;
    const out = await confirmAndRedeliver(caps, "https://hub.example", t0 + REDELIVER_AFTER_MS * 2);
    state.conductorWorking = false;
    expect(out.resent).toBe(0);
    expect(submitted).toHaveLength(1);
  });

  it("FIX-69: 控えは手元のファイルに残り、起動し直した後に読み戻して渡し直せる", async () => {
    const files: Record<string, string> = {};
    const { caps } = fakeCaps({});
    const withFs = {
      ...caps,
      processRun: async (argv: string[]) =>
        argv[0] === "printenv"
          ? { stdout: "/home/t\n", stderr: "", exitCode: 0 }
          : { stdout: "", stderr: "", exitCode: 0 },
      fsWrite: async (path: string, text: string) => {
        files[path] = text;
      },
      fsRead: async (path: string) => {
        const v = files[path];
        if (v === undefined) throw new Error("ENOENT");
        return v;
      },
    } as unknown as Caps;
    await deliverConsoleMessage(withFs, "https://hub.example", msg, 9_000_000);
    expect(Object.keys(files)).toContain("/home/t/.local/share/quartetto/pending-deliveries.json");
    // 起動し直しで state は空になる
    state.pendingDeliveries = {};
    expect(await restorePending(withFs)).toBe(1);
    expect(state.pendingDeliveries[msg.id]?.lastAt).toBe(0);
  });
});

describe("配達の目印", () => {
  it("いまの文と、起動し直す前の会話に残る古い文の両方を照合できる", () => {
    const id = "con_0123456789abcdef";
    const markers = deliveryMarkers(id);
    expect(markers).toContain(`Console で人間が発言しました（${id}）`);
    expect(markers).toContain(`Console から新しい伝言（${id}）`);
    expect(markers).toContain(`人間（Console・${id}）`);
  });
});
