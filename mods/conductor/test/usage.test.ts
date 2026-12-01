import type { PoolUsage, UsageWindow } from "@quartetto/core/pure/usage";
import { beforeEach, describe, expect, it } from "vitest";
import type { Caps, HubFetch } from "../src/caps.js";
import { checkG15 } from "../src/guards.js";
import { state } from "../src/state.js";
import {
  USAGE_MEASURE_EVERY_MS,
  parseAccountUsage,
  usageBriefLine,
  usageTick,
} from "../src/usage.js";

interface Call {
  url: string;
  method: string;
  body: Record<string, unknown>;
}

function fakeCaps(hubUsage: unknown = null): { caps: Caps; calls: Call[] } {
  const calls: Call[] = [];
  const fetch = (async (url: string, init?: { method?: string; body?: string }) => {
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {},
    });
    const body = url.endsWith("/v1/pools")
      ? { items: [{ id: "claude-subscription", usage: hubUsage }] }
      : url.endsWith("/v1/executors")
        ? {
            items: [
              { id: "mac01", pool_id: "claude-subscription" },
              { id: "muse", pool_id: null },
            ],
          }
        : {};
    return { ok: true, status: 200, text: JSON.stringify(body) };
  }) as unknown as HubFetch;
  return { caps: { fetch } as unknown as Caps, calls };
}

const FIVE = "2026-11-30T05:00:00.000Z";
const WEEK = "2026-12-01T22:00:00.000Z";
const windows = (five: number, week: number): UsageWindow[] => [
  { kind: "five_hour", percent_used: five, resets_at: FIVE },
  { kind: "seven_day", percent_used: week, resets_at: WEEK },
];
const puts = (calls: Call[]) => calls.filter((c) => c.method === "PUT");

describe("Claude の契約枠の使用量", () => {
  beforeEach(() => {
    state.usage = null;
    state.usageLoaded = false;
    state.usageMeasuredAt = null;
    state.usageReportedAt = null;
    state.claudeExecutorIds = [];
  });

  it("アカウント全体の使用量の応答から 5時間と1週間を取り出す", () => {
    expect(
      parseAccountUsage({
        five_hour: { utilization: 3.0, resets_at: "2026-11-29T20:59:59.740385+00:00" },
        seven_day: { utilization: 88.0, resets_at: "2026-12-01T21:59:59.740403+00:00" },
        seven_day_opus: null,
      }),
    ).toEqual([
      { kind: "five_hour", percent_used: 3, resets_at: "2026-11-29T20:59:59.740Z" },
      { kind: "seven_day", percent_used: 88, resets_at: "2026-12-01T21:59:59.740Z" },
    ]);
  });

  it("節約の水準に入ったら Hub に書いて一度だけ起こし、同じ水準では起こさない", async () => {
    const { caps, calls } = fakeCaps();
    let now = new Date("2026-11-30T01:00:00.000Z");
    const first = await usageTick(caps, "https://hub", now, async () => windows(3, 88));
    expect(first.wake?.reason).toContain("節約の水準に入りました");
    expect(first.wake?.reason).toContain("1週間 88%");
    expect(puts(calls)[0]?.body.usage).toMatchObject({ level: "save" });
    expect(puts(calls)[0]?.body).not.toHaveProperty("paused_until");
    expect(state.claudeExecutorIds).toEqual(["mac01"]);
    // 間隔の内側では測らない
    const skipped = await usageTick(caps, "https://hub", new Date(now.getTime() + 1000));
    expect(skipped.reported).toBe(false);
    now = new Date(now.getTime() + USAGE_MEASURE_EVERY_MS);
    const again = await usageTick(caps, "https://hub", now, async () => windows(4, 89));
    expect(again.wake).toBeNull();
  });

  it("起動し直した後は Hub に残る前回の水準を読み、同じ水準なら起こさない", async () => {
    const { caps } = fakeCaps({
      windows: windows(3, 88),
      level: "save",
      measured_at: "2026-11-30T00:55:00.000Z",
    });
    const out = await usageTick(
      caps,
      "https://hub",
      new Date("2026-11-30T01:00:00.000Z"),
      async () => windows(3, 88),
    );
    expect(out.wake).toBeNull();
  });

  it("上限の手前では契約枠を戻る時刻まで止め、抜けたら止めを外す", async () => {
    const { caps, calls } = fakeCaps({ windows: windows(3, 88), level: "save", measured_at: "x" });
    let now = new Date("2026-11-30T01:00:00.000Z");
    const stop = await usageTick(caps, "https://hub", now, async () => windows(3, 97.5));
    expect(stop.wake?.reason).toContain("上限の手前です");
    expect(stop.wake?.reason).toContain(WEEK);
    expect(puts(calls).at(-1)?.body).toMatchObject({
      paused_until: WEEK,
      usage: { level: "stop", paused_by_usage: true },
    });
    now = new Date(now.getTime() + USAGE_MEASURE_EVERY_MS);
    const back = await usageTick(caps, "https://hub", now, async () => windows(3, 90));
    expect(back.wake?.reason).toContain("上限の手前を抜けました");
    expect(puts(calls).at(-1)?.body.paused_until).toBeNull();
    expect(puts(calls).at(-1)?.body.usage).not.toHaveProperty("paused_by_usage");
  });

  it("測れなければ何も書かず、水準も変えない", async () => {
    const { caps, calls } = fakeCaps();
    const out = await usageTick(caps, "https://hub", new Date(), async () => []);
    expect(out).toEqual({ wake: null, reported: false });
    expect(puts(calls)).toHaveLength(0);
  });

  it("ブリーフに使用量と節約中を出す", () => {
    state.usage = { windows: windows(3, 88), level: "save", measured_at: "x" };
    const line = usageBriefLine(new Date("2026-11-30T01:00:00.000Z"));
    expect(line).toContain("- Claude の使用量：5時間 3%（4時間0分後に戻る）・1週間 88%");
    expect(line).toContain("節約中：新しい作業は Muse へ");
  });
});

describe("G-15: 節約の間は Claude の Worker を新しく立てない", () => {
  const call = (input: Record<string, unknown>) => ({
    tool: "mcp__quartetto-conductor__qt_exec_start",
    input,
  });
  const ctx = { usageLevel: "save" as const, usageText: "1週間 88%", claudeExecutorIds: ["mac01"] };

  it("Claude の executor と、executor を省いた呼び出しを止め、Muse は通す", () => {
    expect(checkG15(call({ executor_id: "mac01" }), ctx)?.action).toBe("deny");
    expect(checkG15(call({}), ctx)?.action).toBe("deny");
    expect(checkG15(call({ executor_id: "muse" }), ctx)).toBeNull();
    expect(checkG15(call({ executor_id: "mac01" }), { ...ctx, usageLevel: "ok" })).toBeNull();
    expect(checkG15({ tool: "Bash", input: { command: "ls" } }, ctx)).toBeNull();
  });
});

describe("Muse の契約枠の使用量", () => {
  beforeEach(() => {
    state.museUsage = null;
    state.museUsageLoaded = false;
    state.museUsageMeasuredAt = null;
    state.museUsageReportedAt = null;
  });

  const museWindows: UsageWindow[] = [
    { kind: "seven_day", percent_used: 100, resets_at: "2026-12-03T15:00:00.000Z" },
    { kind: "extra_tokens", percent_used: 19, resets_at: null, remaining: "残り32億トークン" },
  ];

  function museCaps() {
    const calls: Call[] = [];
    const fetch = (async (url: string, init?: { method?: string; body?: string }) => {
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {},
      });
      const body = url.endsWith("/v1/pools")
        ? { items: [] }
        : url.endsWith("/v1/executors")
          ? { items: [{ id: "muse-browser", kind: "muse", config: { ssh_host: "mac02" } }] }
          : {};
      return { ok: true, status: 200, text: JSON.stringify(body) };
    }) as unknown as HubFetch;
    return { caps: { fetch } as unknown as Caps, calls };
  }

  it("qt-muse usage の出力から窓を取り出す", async () => {
    const { parseQtMuseUsage } = await import("../src/usage.js");
    const stdout = `${JSON.stringify({ windows: museWindows, measured_at: "x" })}\n`;
    expect(parseQtMuseUsage(stdout)).toEqual(museWindows);
    expect(parseQtMuseUsage("not json")).toEqual([]);
    expect(parseQtMuseUsage(JSON.stringify({ state: "driver_error" }))).toEqual([]);
  });

  it("測って muse pool に書き、間隔内は測り直さない", async () => {
    const { museUsageTick } = await import("../src/usage.js");
    const { caps, calls } = museCaps();
    const now = new Date("2026-12-01T02:00:00.000Z");
    let measured = 0;
    const measure = async (_caps: Caps, host: string) => {
      measured++;
      expect(host).toBe("mac02");
      return museWindows;
    };
    const first = await museUsageTick(caps, "https://hub", now, measure);
    expect(first.reported).toBe(true);
    expect(measured).toBe(1);
    const put = puts(calls).find((c) => c.url.endsWith("/v1/pools/muse-subscription"));
    expect(put).toBeTruthy();
    expect((put?.body.usage as PoolUsage).level).toBe("stop");
    expect((put?.body.usage as PoolUsage).windows).toEqual(museWindows);
    const skipped = await museUsageTick(
      caps,
      "https://hub",
      new Date(now.getTime() + 1000),
      measure,
    );
    expect(skipped.reported).toBe(false);
    expect(measured).toBe(1);
  });

  it("muse executor が居なければ何もしない", async () => {
    const { museUsageTick } = await import("../src/usage.js");
    const { caps } = fakeCaps();
    const out = await museUsageTick(caps, "https://hub", new Date(), async () => museWindows);
    expect(out.reported).toBe(false);
  });
});
