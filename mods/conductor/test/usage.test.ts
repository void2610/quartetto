import { CLAUDE_USAGE_POOL_ID, type PoolUsage, type UsageWindow } from "@quartetto/core/pure/usage";
import { beforeEach, describe, expect, it } from "vitest";
import type { Caps, HubFetch } from "../src/caps.js";
import { checkG15 } from "../src/guards.js";
import { USAGE_GRANT_MS, USAGE_WAIVER_MS, usageGrantedUntil } from "../src/merge-grant.js";
import { state } from "../src/state.js";
import {
  ANTIGRAVITY_POOL_ID,
  MUSE_POOL_ID,
  USAGE_MEASURE_EVERY_MS,
  USAGE_SOURCES,
  ensureClaudeExecutorIds,
  formatHmJst,
  parseAccountUsage,
  parseAgyUsage,
  parseQtMuseUsage,
  poolUsageEntry,
  poolUsageTick,
  readOauthToken,
  usageBriefLines,
  usageLimitMessage,
  usageTicks,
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
              { id: "mac-a", pool_id: "claude-subscription" },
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

const sourceOf = (poolId: string) => {
  const s = USAGE_SOURCES.find((x) => x.poolId === poolId);
  if (!s) throw new Error(`source not found: ${poolId}`);
  return s;
};

describe("Claude の契約枠の使用量", () => {
  beforeEach(() => {
    state.poolUsage = {};
    state.claudeExecutorIds = [];
    state.usageLimitNotifiedUntil = null;
    state.conductorUsageLimitUntil = null;
    state.conductorWorking = false;
  });

  const claudeSource = sourceOf(CLAUDE_USAGE_POOL_ID);
  const execs = [
    { id: "mac-a", pool_id: "claude-subscription" },
    { id: "muse", pool_id: null },
  ];
  const tick = (
    caps: Caps,
    now: Date,
    measure: (caps: Caps) => Promise<UsageWindow[]>,
    hubUsage?: unknown,
  ) => poolUsageTick(claudeSource, caps, "https://hub", now, execs, measure);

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
    const first = await tick(caps, now, async () => windows(3, 88));
    expect(first.wake?.reason).toContain("節約の水準に入りました");
    expect(first.wake?.reason).toContain("1週間 88%");
    expect(puts(calls)[0]?.body.usage).toMatchObject({ level: "save" });
    expect(puts(calls)[0]?.body).not.toHaveProperty("paused_until");
    // 間隔の内側では測らない
    const skipped = await tick(caps, new Date(now.getTime() + 1000), async () => windows(3, 88));
    expect(skipped.reported).toBe(false);
    now = new Date(now.getTime() + USAGE_MEASURE_EVERY_MS);
    const again = await tick(caps, now, async () => windows(4, 89));
    expect(again.wake).toBeNull();
  });

  it("起動し直した後は Hub に残る前回の水準を読み、同じ水準なら起こさない", async () => {
    const { caps } = fakeCaps({
      windows: windows(3, 88),
      level: "save",
      measured_at: "2026-11-30T00:55:00.000Z",
    });
    const out = await tick(caps, new Date("2026-11-30T01:00:00.000Z"), async () => windows(3, 88));
    expect(out.wake).toBeNull();
  });

  it("上限の手前では契約枠を戻る時刻まで止め、抜けたら止めを外す", async () => {
    const { caps, calls } = fakeCaps({ windows: windows(3, 88), level: "save", measured_at: "x" });
    let now = new Date("2026-11-30T01:00:00.000Z");
    const stop = await tick(caps, now, async () => windows(3, 97.5));
    expect(stop.wake?.reason).toContain("上限の手前です");
    expect(stop.wake?.reason).toContain(WEEK);
    expect(puts(calls).at(-1)?.body).toMatchObject({
      paused_until: WEEK,
      usage: { level: "stop", paused_by_usage: true },
    });
    now = new Date(now.getTime() + USAGE_MEASURE_EVERY_MS);
    const back = await tick(caps, now, async () => windows(3, 90));
    expect(back.wake?.reason).toContain("上限の手前を抜けました");
    expect(puts(calls).at(-1)?.body.paused_until).toBeNull();
    expect(puts(calls).at(-1)?.body.usage).not.toHaveProperty("paused_by_usage");
  });

  it("人間が使用量を気にするなと言っている間は、上限の手前でも契約枠を止めず、止めていた枠も外す", async () => {
    const { caps, calls } = fakeCaps({
      windows: windows(3, 97),
      level: "stop",
      measured_at: "x",
      paused_by_usage: true,
    });
    let now = new Date("2026-11-30T01:00:00.000Z");
    const waivedUntil = now.getTime() + 60 * 60_000;
    const waived = await poolUsageTick(
      claudeSource,
      caps,
      "https://hub",
      now,
      execs,
      async () => windows(3, 97.5),
      async () => waivedUntil,
    );
    expect(puts(calls).at(-1)?.body.paused_until).toBeNull();
    expect(puts(calls).at(-1)?.body.usage).not.toHaveProperty("paused_by_usage");
    expect(waived.wake?.reason).toContain("契約枠は止めず");
    expect(waived.wake?.attention).toBe(false);
    // 言いつけの期限が切れたら止め、Conductor に知らせる
    now = new Date(waivedUntil + 1);
    const expired = await poolUsageTick(
      claudeSource,
      caps,
      "https://hub",
      now,
      execs,
      async () => windows(3, 97.5),
      async () => waivedUntil,
    );
    expect(puts(calls).at(-1)?.body).toMatchObject({ paused_until: WEEK });
    expect(expired.wake?.reason).toContain("上限の手前です");
    expect(expired.wake?.attention).toBe(true);
  });

  it("上限の知らせの文は戻る時刻を日本時間の HH:MM で出す", () => {
    expect(formatHmJst(FIVE)).toBe("14:00");
    expect(usageLimitMessage(FIVE)).toBe(
      "Conductor は Claude の使用量の上限で 14:00 まで返事ができません。発言は受け取っていて、14:00 に順に返事をします",
    );
  });

  it("窓が 100% になったら会話に1回だけ知らせ、様子に上限と戻る時刻を載せ、戻ったら消す", async () => {
    const { caps, calls } = fakeCaps();
    let now = new Date("2026-11-30T01:00:00.000Z");
    const first = await tick(caps, now, async () => windows(100, 88));
    expect(first.limitNotified).toBe(true);
    const replies = calls.filter((c) => c.url.includes("/v1/console/replies"));
    expect(replies).toHaveLength(1);
    expect(replies[0]?.body.text).toBe(usageLimitMessage(FIVE));
    const conductorPuts = calls.filter((c) => c.url.includes("/v1/console/conductor"));
    expect(conductorPuts.at(-1)?.body.usage_limit_until).toBe(FIVE);
    // 次の回も 100% のままなら出し直さず、様子も書き直さない
    now = new Date(now.getTime() + USAGE_MEASURE_EVERY_MS);
    const again = await tick(caps, now, async () => windows(100, 89));
    expect(again.limitNotified).toBeFalsy();
    expect(calls.filter((c) => c.url.includes("/v1/console/replies"))).toHaveLength(1);
    expect(calls.filter((c) => c.url.includes("/v1/console/conductor"))).toHaveLength(
      conductorPuts.length,
    );
    // 窓が戻ったら様子の上限を消し、次の上限ではまた知らせる
    now = new Date(now.getTime() + USAGE_MEASURE_EVERY_MS);
    await tick(caps, now, async () => windows(3, 88));
    expect(
      calls.filter((c) => c.url.includes("/v1/console/conductor")).at(-1)?.body.usage_limit_until,
    ).toBeNull();
    now = new Date(now.getTime() + USAGE_MEASURE_EVERY_MS);
    const next = await tick(caps, now, async () => windows(100, 88));
    expect(next.limitNotified).toBe(true);
    expect(calls.filter((c) => c.url.includes("/v1/console/replies"))).toHaveLength(2);
  });

  it("起動し直した後は Hub に残る 100% の窓を見て、同じ上限を知らせ直さない", async () => {
    const { caps, calls } = fakeCaps({
      windows: windows(100, 88),
      level: "stop",
      measured_at: "2026-11-30T00:55:00.000Z",
      paused_by_usage: true,
    });
    const out = await tick(caps, new Date("2026-11-30T01:00:00.000Z"), async () =>
      windows(100, 88),
    );
    expect(out.limitNotified).toBeFalsy();
    expect(calls.filter((c) => c.url.includes("/v1/console/replies"))).toHaveLength(0);
    // 様子には上限を載せる
    expect(
      calls.filter((c) => c.url.includes("/v1/console/conductor")).at(-1)?.body.usage_limit_until,
    ).toBe(FIVE);
  });

  it("100% でなければ知らせず、様子にも載せない", async () => {
    const { caps, calls } = fakeCaps();
    await tick(caps, new Date("2026-11-30T01:00:00.000Z"), async () => windows(99, 99));
    expect(calls.filter((c) => c.url.includes("/v1/console/replies"))).toHaveLength(0);
    expect(calls.filter((c) => c.url.includes("/v1/console/conductor"))).toHaveLength(0);
  });

  it("測れなければ何も書かず、水準も変えない", async () => {
    const { caps, calls } = fakeCaps();
    const out = await tick(caps, new Date(), async () => []);
    expect(out).toEqual({ wake: null, reported: false });
    expect(puts(calls)).toHaveLength(0);
  });

  it("ブリーフに使用量と節約中を出す", () => {
    poolUsageEntry(CLAUDE_USAGE_POOL_ID).usage = {
      windows: windows(3, 88),
      level: "save",
      measured_at: "x",
    };
    const lines = usageBriefLines(new Date("2026-11-30T01:00:00.000Z"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("- Claude の使用量：5時間 3%（4時間0分後に戻る）・1週間 88%");
    expect(lines[0]).toContain("節約中：新しい作業は Muse へ");
  });

  it("ensureClaudeExecutorIds は Claude の id が空のときだけ executor 一覧を読む", async () => {
    const { caps, calls } = fakeCaps();
    await ensureClaudeExecutorIds(caps, "https://hub");
    expect(state.claudeExecutorIds).toEqual(["mac-a"]);
    const reads = calls.length;
    await ensureClaudeExecutorIds(caps, "https://hub");
    expect(calls.length).toBe(reads);
  });

  it("usageTicks は executor 一覧から Claude の id を更新し、全 source を測る", async () => {
    const { caps, calls } = fakeCaps();
    const out = await usageTicks(caps, "https://hub", new Date("2026-11-30T01:00:00.000Z"), {
      [CLAUDE_USAGE_POOL_ID]: async () => windows(3, 88),
      [MUSE_POOL_ID]: async () => [],
      [ANTIGRAVITY_POOL_ID]: async () => [],
    });
    expect(state.claudeExecutorIds).toEqual(["mac-a"]);
    expect(out.wakes).toHaveLength(1);
    expect(puts(calls).some((c) => c.url.endsWith("/v1/pools/claude-subscription"))).toBe(true);
  });
});

describe("readOauthToken", () => {
  const credential = JSON.stringify({ claudeAiOauth: { accessToken: "tok" } });
  const capsWith = (outputs: Record<string, { exitCode: number; stdout: string }>) =>
    ({
      processRun: async (argv: string[]) =>
        outputs[argv[0] ?? ""] ?? { exitCode: 1, stdout: "", stderr: "" },
    }) as unknown as Caps;

  it("キーチェーンに無い Linux では ~/.claude/.credentials.json から読む", async () => {
    const caps = capsWith({ sh: { exitCode: 0, stdout: credential } });
    expect(await readOauthToken(caps)).toBe("tok");
  });

  it("キーチェーンにあればそれを使い、どこにも無ければ null", async () => {
    expect(await readOauthToken(capsWith({ security: { exitCode: 0, stdout: credential } }))).toBe(
      "tok",
    );
    expect(await readOauthToken(capsWith({ sh: { exitCode: 0, stdout: "{}" } }))).toBeNull();
  });
});

describe("G-15: 節約の間は Claude の Worker を新しく立てない", () => {
  const call = (input: Record<string, unknown>) => ({
    tool: "mcp__quartetto-conductor__qt_exec_start",
    input,
  });
  const ctx = { usageLevel: "save" as const, usageText: "1週間 88%", claudeExecutorIds: ["mac-a"] };

  it("Claude の executor と、executor を省いた呼び出しを止め、Muse は通す", () => {
    expect(checkG15(call({ executor_id: "mac-a" }), ctx)?.action).toBe("deny");
    expect(checkG15(call({}), ctx)?.action).toBe("deny");
    expect(checkG15(call({ executor_id: "muse" }), ctx)).toBeNull();
    expect(checkG15(call({ executor_id: "mac-a" }), { ...ctx, usageLevel: "ok" })).toBeNull();
    expect(checkG15({ tool: "Bash", input: { command: "ls" } }, ctx)).toBeNull();
  });

  it("人間が Claude の Worker を言いつけた後の1時間だけ通す", () => {
    const at = Date.parse("2026-12-04T14:00:00Z");
    const until = usageGrantedUntil([
      {
        action: "answer",
        text: "進める：人間の言いつけがあれば G-15 を通す口を足し、win-a で Worker を始める",
        created_at: "2026-12-04T14:00:00Z",
      },
      { action: "reply", text: "Claude で進めろ", created_at: "2026-12-04T14:10:00Z" },
    ]);
    expect(until).toBe(at + USAGE_GRANT_MS);
    expect(
      checkG15(call({ executor_id: "mac-a" }), { ...ctx, usageGrantedUntil: until, nowMs: at + 1 }),
    ).toBeNull();
    expect(
      checkG15(call({ executor_id: "mac-a" }), {
        ...ctx,
        usageGrantedUntil: until,
        nowMs: at + USAGE_GRANT_MS,
      })?.action,
    ).toBe("deny");
    expect(
      usageGrantedUntil([
        { action: "note", text: "win-a で進めて", created_at: "2026-12-04T14:00:00Z" },
      ]),
    ).toBeNull();
  });

  it("人間が使用量を気にするなと言った後は、夜を越えて通す", () => {
    const at = Date.parse("2026-12-04T14:38:00Z");
    const until = usageGrantedUntil([
      {
        action: "note",
        text: "あとクロードのリセットを使うから、使用料に関しては、一旦気にするな。",
        created_at: "2026-12-04T14:38:00Z",
      },
    ]);
    expect(until).toBe(at + USAGE_WAIVER_MS);
  });
});

describe("Muse の契約枠の使用量", () => {
  beforeEach(() => {
    state.poolUsage = {};
  });

  const museWindows: UsageWindow[] = [
    { kind: "seven_day", percent_used: 100, resets_at: "2026-12-03T15:00:00.000Z" },
    { kind: "extra_tokens", percent_used: 19, resets_at: null, remaining: "残り32億トークン" },
  ];
  const museSource = sourceOf(MUSE_POOL_ID);
  const museExecs = [{ id: "muse-browser", kind: "muse", config: { ssh_host: "mac-b" } }];

  function museCaps() {
    const calls: Call[] = [];
    const fetch = (async (url: string, init?: { method?: string; body?: string }) => {
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {},
      });
      const body = url.endsWith("/v1/pools") ? { items: [] } : {};
      return { ok: true, status: 200, text: JSON.stringify(body) };
    }) as unknown as HubFetch;
    return { caps: { fetch } as unknown as Caps, calls };
  }

  it("qt-muse usage の出力から窓を取り出す", () => {
    const stdout = `${JSON.stringify({ windows: museWindows, measured_at: "x" })}\n`;
    expect(parseQtMuseUsage(stdout)).toEqual(museWindows);
    expect(parseQtMuseUsage("not json")).toEqual([]);
    expect(parseQtMuseUsage(JSON.stringify({ state: "driver_error" }))).toEqual([]);
  });

  it("測って muse pool に書き、間隔内は測り直さない。止める・起こすはしない", async () => {
    const { caps, calls } = museCaps();
    const now = new Date("2026-12-01T02:00:00.000Z");
    let measured = 0;
    const measure = async () => {
      measured++;
      return museWindows;
    };
    const first = await poolUsageTick(museSource, caps, "https://hub", now, museExecs, measure);
    expect(first.reported).toBe(true);
    expect(first.wake).toBeNull();
    expect(measured).toBe(1);
    const put = puts(calls).find((c) => c.url.endsWith("/v1/pools/muse-subscription"));
    expect(put).toBeTruthy();
    // まだ無い pool なので容量と止める期限を明示して作るが、止めはしない (paused_until は null)
    expect(put?.body).toMatchObject({ capacity: null, paused_until: null });
    expect((put?.body.usage as PoolUsage).level).toBe("stop");
    expect((put?.body.usage as PoolUsage).windows).toEqual(museWindows);
    const skipped = await poolUsageTick(
      museSource,
      caps,
      "https://hub",
      new Date(now.getTime() + 1000),
      museExecs,
      measure,
    );
    expect(skipped.reported).toBe(false);
    expect(measured).toBe(1);
  });

  it("既定の測り方は muse executor のホスト (config.ssh_host) を使う", async () => {
    // 既定の measure は qt-muse を実行するため、ここでは measure が executors を
    // 受け取ることだけを確かめる (ホストの解決は source.measure の中)
    const seen: readonly unknown[] = [];
    const measure = async (_caps: Caps, executors: readonly unknown[]) => {
      (seen as unknown[]).push(...executors);
      return museWindows;
    };
    const { caps } = museCaps();
    await poolUsageTick(
      museSource,
      caps,
      "https://hub",
      new Date("2026-12-01T02:00:00.000Z"),
      museExecs,
      measure as never,
    );
    expect(seen).toEqual(museExecs);
  });

  it("muse executor の config.ssh_host が無ければ、既定の測り方は mac-a を補わずに誤りにする", async () => {
    await expect(
      museSource.measure({} as Caps, [{ id: "muse-browser", kind: "muse", config: {} }]),
    ).rejects.toThrow("executor muse-browser の config.ssh_host がありません");
  });

  it("muse executor が居なければ既定の測り方は空を返し、何も書かない", async () => {
    const { caps, calls } = fakeCaps();
    const out = await usageTicks(caps, "https://hub", new Date("2026-12-01T02:00:00.000Z"), {
      [CLAUDE_USAGE_POOL_ID]: async () => [],
      [ANTIGRAVITY_POOL_ID]: async () => [],
    });
    expect(out.wakes).toEqual([]);
    expect(puts(calls).filter((c) => c.url.includes("muse-subscription"))).toHaveLength(0);
  });
});

describe("agy の契約枠の使用量", () => {
  beforeEach(() => {
    state.poolUsage = {};
  });

  const agyOut = JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                window: "weekly",
                remaining_fraction: 0.92,
                reset_time: "2026-12-17T14:20:23Z",
              },
              {
                id: "gemini-5h",
                window: "5h",
                remaining_fraction: 0.7336,
                reset_time: "2026-12-11T11:03:33Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
              {
                id: "3p-5h",
                window: "5h",
                remaining_fraction: 0.5,
                reset_time: "2026-12-11T09:00:00Z",
              },
            ],
          },
        ],
      },
    },
  });

  it("既定のモデルでは Gemini の組の窓を 5時間・1週間の順で取り出す", () => {
    expect(parseAgyUsage(agyOut, null)).toEqual([
      { kind: "five_hour", percent_used: 26.6, resets_at: "2026-12-11T11:03:33.000Z" },
      { kind: "seven_day", percent_used: 8, resets_at: "2026-12-17T14:20:23.000Z" },
    ]);
  });

  it("Claude か GPT のモデルを選んでいれば、その組の窓を取り出す", () => {
    expect(parseAgyUsage(agyOut, "Claude Opus 5.5")).toEqual([
      { kind: "five_hour", percent_used: 50, resets_at: "2026-12-11T09:00:00.000Z" },
      { kind: "seven_day", percent_used: 0, resets_at: null },
    ]);
  });

  it("サインインしていないなどで形が違えば空を返す", () => {
    expect(parseAgyUsage("Error: Please sign in to view account usage.", null)).toEqual([]);
    expect(parseAgyUsage(JSON.stringify({ status: "SUCCESS" }), null)).toEqual([]);
  });

  it("agy の executor が居なければ既定の測り方は空を返す", async () => {
    const source = sourceOf(ANTIGRAVITY_POOL_ID);
    await expect(
      source.measure({} as Caps, [{ id: "claude", kind: "claude-local" }]),
    ).resolves.toEqual([]);
  });

  it("既定の測り方は Conductor の台で agy usage を流し、executor のモデルの組を読む", async () => {
    const argvs: string[][] = [];
    const caps = {
      processRun: async (argv: string[]) => {
        argvs.push(argv);
        return { exitCode: 0, stdout: agyOut, stderr: "" };
      },
    } as unknown as Caps;
    const out = await sourceOf(ANTIGRAVITY_POOL_ID).measure(caps, [
      { id: "antigravity", kind: "antigravity", config: { model: "gpt-6" } },
    ]);
    expect(argvs[0]?.join(" ")).toContain("agy usage --json");
    expect(out.map((w) => w.percent_used)).toEqual([50, 0]);
  });
});
