import { AGENT_CATALOG, METERED_KINDS } from "@quartetto/core/pure/agent-catalog";
import { checkG15, checkG17 } from "@quartetto/core/pure/guards";
import {
  USAGE_GRANT_MS,
  USAGE_WAIVER_MS,
  usageGrantedUntil,
} from "@quartetto/core/pure/merge-grant";
import {
  CLAUDE_USAGE_POOL_ID,
  type PoolUsage,
  USAGE_REPORT_EVERY_MS,
  type UsageWindow,
} from "@quartetto/core/pure/usage";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseAgyUsage } from "../src/adapters/antigravity-usage.js";
import { parseClaudeUsage } from "../src/adapters/claude-usage.js";
import { parseQtMuseUsage } from "../src/adapters/muse-usage.js";
import { createAdapter } from "../src/adapters/registry.js";
import { readUsage } from "../src/adapters/usage-common.js";
import { usageSources } from "../src/adapters/usage.js";
import type { Caps, HubFetch } from "../src/caps.js";
import { state } from "../src/state.js";
import { formatHmJst, usageDecision, usageLimitMessage } from "../src/usage-policy.js";
import { restoreClaudeUsage } from "../src/usage-store.js";
import {
  ensureClaudeAgentIds,
  poolUsageEntry,
  poolUsageTick,
  usageBriefLines,
  usageGuardContext,
  usageTicks,
} from "../src/usage.js";

const { poolId: ANTIGRAVITY_POOL_ID } = AGENT_CATALOG.antigravity.usage;
const { poolId: MUSE_POOL_ID } = AGENT_CATALOG.muse.usage;
const USAGE_MEASURE_EVERY_MS = AGENT_CATALOG.claude.usage.measureEveryMs;

interface Call {
  url: string;
  method: string;
  body: Record<string, unknown>;
}

function fakeCaps(
  hubUsage: unknown = null,
  poolFields: { usage_paused_until?: string | null; manual_paused_until?: string | null } = {},
): { caps: Caps; calls: Call[] } {
  const calls: Call[] = [];
  const fetch = (async (url: string, init?: { method?: string; body?: string }) => {
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {},
    });
    const body = url.endsWith("/v1/pools")
      ? { items: [{ id: "claude-subscription", usage: hubUsage, ...poolFields }] }
      : url.endsWith("/v1/agents")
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
  const s = usageSources([
    { id: "muse-browser", kind: "muse", config: { ssh_host: "mac-b" } },
    { id: "agy", kind: "antigravity" },
  ]).find((x) => x.poolId === poolId);
  if (!s) throw new Error(`source not found: ${poolId}`);
  return s;
};

describe("Claude の契約枠の使用量", () => {
  beforeEach(() => {
    state.poolUsage = {};
    state.claudeAgentIds = [];
    state.usageLimitNotifiedUntil = null;
    state.wakeQueue.pendingUsageNotice = null;
    state.conductorUsageLimitUntil = null;
    state.conductorWorking = false;
  });

  const claudeSource = sourceOf(CLAUDE_USAGE_POOL_ID);
  const tick = (
    caps: Caps,
    now: Date,
    measure: (caps: Caps) => Promise<UsageWindow[]>,
    hubUsage?: unknown,
  ) => poolUsageTick(claudeSource, caps, "https://hub", now, measure);

  it("Claude の契約全体の 5 時間と週間だけを UTC で受け取る", () => {
    expect(
      parseClaudeUsage(
        usageReply([
          "Current session: 3% used · 2h of 5h · resets Nov 30 at 5am (UTC)",
          "Current week (all models): 88% used · day 1 of 7 · resets Dec 1 at 10pm (UTC)",
          "Current week (Fable): 42% used · resets Dec 1 at 10pm (UTC)",
        ]),
        new Date("2026-11-30T01:00:00Z"),
      ),
    ).toEqual(windows(3, 88));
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

  it("通知の失敗で停止を遅らせず、次の見回りで通知だけを再送する", async () => {
    const { caps, calls } = fakeCaps();
    const fetch = caps.fetch;
    let attempts = 0;
    caps.fetch = async (url, init) => {
      if (url.endsWith("/replies") && attempts++ === 0) {
        expect(puts(calls).some((c) => c.body.usage_paused_until === FIVE)).toBe(true);
        return { ok: false, status: 503, text: "{}" };
      }
      return fetch(url, init);
    };
    const now = new Date("2026-11-30T01:00:00Z");
    const measure = vi.fn(async () => windows(100, 30));
    const first = await tick(caps, now, measure);
    expect(first.reported).toBe(true);
    expect(first.wake?.attention).toBe(true);
    expect(state.conductorUsageLimitUntil).toBe(FIVE);
    expect(state.wakeQueue.pendingUsageNotice?.until).toBe(FIVE);
    const count = puts(calls).length;
    const retry = await tick(caps, new Date(+now + 60000), measure);
    expect(retry).toEqual({ reported: false, wake: null, limitNotified: true });
    await tick(caps, new Date(+now + 120000), measure);
    expect(attempts).toBe(2);
    expect(puts(calls)).toHaveLength(count);
    expect(measure).toHaveBeenCalledTimes(1);
  });

  it("上限を過ぎた未送信通知は再送しない", async () => {
    const { caps, calls } = fakeCaps();
    state.wakeQueue.pendingUsageNotice = { until: FIVE, attempt: 1 };
    await tick(caps, new Date(FIVE), async () => []);
    expect(state.wakeQueue.pendingUsageNotice).toBeNull();
    expect(calls.some((c) => c.url.endsWith("/replies"))).toBe(false);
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

  it("自動停止中は同じ期限を再送せず、定期報告と使用率の変化だけを送る", async () => {
    const { caps, calls } = fakeCaps();
    const start = Date.parse("2026-11-30T01:00:00Z");
    const measure = (elapsed: number, percent = 97) =>
      tick(caps, new Date(start + elapsed), async () => windows(percent, 12));
    await measure(0);
    expect(puts(calls)[0]?.body.usage_paused_until).toBe(FIVE);
    expect((await measure(USAGE_MEASURE_EVERY_MS)).reported).toBe(false);
    expect(puts(calls)).toHaveLength(1);
    expect((await measure(USAGE_REPORT_EVERY_MS)).reported).toBe(true);
    expect((await measure(USAGE_REPORT_EVERY_MS + USAGE_MEASURE_EVERY_MS, 98)).reported).toBe(true);
    expect(
      puts(calls)
        .slice(1)
        .map((c) => Object.keys(c.body)),
    ).toEqual([["usage"], ["usage"]]);
  });

  it("復元した自動停止の期限だけを比較し、再起動直後も期限が違うときだけ書き直す", async () => {
    const now = new Date("2026-11-30T01:00:00Z");
    const usage = {
      windows: windows(97, 12),
      level: "stop",
      measured_at: new Date(+now - USAGE_MEASURE_EVERY_MS).toISOString(),
      paused_by_usage: true,
    };
    for (const until of [FIVE, WEEK, null]) {
      state.poolUsage = {};
      const { caps, calls } = fakeCaps(usage, {
        usage_paused_until: until,
        manual_paused_until: WEEK,
      });
      const measure = vi.fn(async () => windows(97, 12));
      await restoreClaudeUsage(caps, "https://hub", now);
      const result = await tick(caps, now, measure);
      expect(measure).toHaveBeenCalledOnce();
      expect(result.reported).toBe(until !== FIVE);
      expect(puts(calls).map((c) => c.body.usage_paused_until)).toEqual(
        until === FIVE ? [] : [FIVE],
      );
    }
  });

  it("自動停止の保存に失敗したら、次回も同じ期限を送る", async () => {
    const { caps, calls } = fakeCaps();
    const fetch = caps.fetch;
    let failed = false;
    caps.fetch = async (url, init) => {
      if (!failed && init.method === "PUT") {
        failed = true;
        return { ok: false, status: 503, text: "{}" };
      }
      return fetch(url, init);
    };
    const now = new Date("2026-11-30T01:00:00Z");
    await tick(caps, now, async () => windows(97, 12));
    await tick(caps, new Date(+now + USAGE_MEASURE_EVERY_MS), async () => windows(97, 12));
    expect(puts(calls)[0]?.body.usage_paused_until).toBe(FIVE);
  });

  it("上限の手前では契約枠を戻る時刻まで止め、抜けたら止めを外す", async () => {
    const { caps, calls } = fakeCaps({ windows: windows(3, 88), level: "save", measured_at: "x" });
    let now = new Date("2026-11-30T01:00:00.000Z");
    const stop = await tick(caps, now, async () => windows(3, 97.5));
    expect(stop.wake?.reason).toContain("上限の手前です");
    expect(stop.wake?.reason).toContain(WEEK);
    expect(puts(calls).at(-1)?.body).toMatchObject({
      usage_paused_until: WEEK,
      usage: { level: "stop", paused_by_usage: true },
    });
    now = new Date(now.getTime() + USAGE_MEASURE_EVERY_MS);
    const back = await tick(caps, now, async () => windows(3, 90));
    expect(back.wake?.reason).toContain("上限の手前を抜けました");
    expect(puts(calls).at(-1)?.body.usage_paused_until).toBeNull();
    expect(puts(calls).at(-1)?.body.usage).not.toHaveProperty("paused_by_usage");
  });

  it("人間が使用量を気にするなと言っている間は、上限の手前でも契約枠を止めず、止めていた枠も外す", async () => {
    const { caps, calls } = fakeCaps(
      {
        windows: windows(3, 97),
        level: "stop",
        measured_at: "x",
        paused_by_usage: true,
      },
      { usage_paused_until: WEEK },
    );
    let now = new Date("2026-11-30T01:00:00.000Z");
    const waivedUntil = now.getTime() + 60 * 60_000;
    const waived = await poolUsageTick(
      claudeSource,
      caps,
      "https://hub",
      now,
      async () => windows(3, 97.5),
      async () => waivedUntil,
    );
    expect(puts(calls).at(-1)?.body.usage_paused_until).toBeNull();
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
      async () => windows(3, 97.5),
      async () => waivedUntil,
    );
    expect(puts(calls).at(-1)?.body).toMatchObject({ usage_paused_until: WEEK });
    expect(expired.wake?.reason).toContain("上限の手前です");
    expect(expired.wake?.attention).toBe(true);
  });

  it("初回の測定前にも Hub の水準を復元し、リセット済みの期間は判定から外す", async () => {
    const until = new Date(Date.now() + 3600000).toISOString();
    const { caps, calls } = fakeCaps({
      windows: [
        {
          kind: "five_hour",
          percent_used: 100,
          resets_at: new Date(Date.now() - 1000).toISOString(),
        },
        { kind: "seven_day", percent_used: 86, resets_at: until },
      ],
      level: "stop",
      measured_at: new Date().toISOString(),
    });
    const call = { tool: "qt_exec_start", input: { agent_id: "mac-a" } };
    const [, ctx] = await Promise.all([
      restoreClaudeUsage(caps, "https://hub"),
      usageGuardContext(caps, "https://hub", call),
    ]);
    expect(ctx.usageLevel).toBe("save");
    expect(checkG15(call, ctx)?.action).toBe("deny");
    expect(state.conductorUsageLimitUntil).toBeNull();
    expect(calls.filter((c) => c.url.endsWith("/v1/pools"))).toHaveLength(1);
    expect(puts(calls)).toEqual([]);
  });

  it("再起動時に上限の表示を復元しても初回測定は省かない", async () => {
    const { caps } = fakeCaps({ windows: windows(100, 30), level: "stop", measured_at: FIVE });
    const now = new Date("2026-11-30T01:00:00Z");
    await restoreClaudeUsage(caps, "https://hub", now);
    expect(state.conductorUsageLimitUntil).toBe(FIVE);
    const measured = await tick(caps, now, async () => windows(5, 10));
    expect(measured.reported).toBe(true);
    expect(state.conductorUsageLimitUntil).toBeNull();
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
    const conductorPuts = calls.filter((c) => c.url.includes("/v1/conductor/session/state"));
    expect(conductorPuts.at(-1)?.body.usage_limit_until).toBe(FIVE);
    // 次の回も 100% のままなら出し直さず、様子も書き直さない
    now = new Date(now.getTime() + USAGE_MEASURE_EVERY_MS);
    const again = await tick(caps, now, async () => windows(100, 89));
    expect(again.limitNotified).toBeFalsy();
    expect(calls.filter((c) => c.url.includes("/v1/console/replies"))).toHaveLength(1);
    expect(calls.filter((c) => c.url.includes("/v1/conductor/session/state"))).toHaveLength(
      conductorPuts.length,
    );
    // 窓が戻ったら様子の上限を消し、次の上限ではまた知らせる
    now = new Date(now.getTime() + USAGE_MEASURE_EVERY_MS);
    await tick(caps, now, async () => windows(3, 88));
    expect(
      calls.filter((c) => c.url.includes("/v1/conductor/session/state")).at(-1)?.body
        .usage_limit_until,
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
      calls.filter((c) => c.url.includes("/v1/conductor/session/state")).at(-1)?.body
        .usage_limit_until,
    ).toBe(FIVE);
  });

  it("100% でなければ知らせず、様子にも載せない", async () => {
    const { caps, calls } = fakeCaps();
    await tick(caps, new Date("2026-11-30T01:00:00.000Z"), async () => windows(99, 99));
    expect(calls.filter((c) => c.url.includes("/v1/console/replies"))).toHaveLength(0);
    expect(calls.filter((c) => c.url.includes("/v1/conductor/session/state"))).toHaveLength(0);
  });

  it("連続して測れなければ最初の失敗時刻だけを書き、停止中の水準を保つ", async () => {
    const now = new Date();
    const usage = {
      level: "stop",
      windows: windows(99, 20),
      measured_at: FIVE,
      paused_by_usage: true,
    };
    const { caps, calls } = fakeCaps(usage);
    const out = await tick(caps, now, async () => []);
    expect(out).toEqual({ wake: null, reported: false });
    await tick(caps, new Date(+now + claudeSource.measureEveryMs), async () => []);
    await tick(caps, new Date(+now + 2 * claudeSource.measureEveryMs), async () => {
      throw new Error("timed out: private detail");
    });
    expect(puts(calls).map((c) => c.body)).toEqual([
      { usage_failed_at: now.toISOString(), usage_failure: "invalid_response" },
      { usage_failed_at: now.toISOString(), usage_failure: "timeout" },
    ]);
    expect(poolUsageEntry(CLAUDE_USAGE_POOL_ID).usage).toEqual(usage);
  });

  it("Claude は代わりの値も取れないときだけ原因を返す", async () => {
    const { caps } = fakeCaps();
    caps.processRun = async () => ({
      exitCode: 1,
      stdout: usageReply(["Please log in with /login"]),
      stderr: "",
      isStdoutTruncated: false,
      isStderrTruncated: false,
    });
    const measure = () => readUsage(claudeSource.measure, caps, claudeSource.agent, "https://hub");
    expect(await measure()).toEqual({ ok: false, reason: "unauthenticated" });
    caps.sessionRateLimits = async () => [{ kind: "five_hour", percentUsed: 15 }];
    expect(await measure()).toEqual({
      ok: true,
      windows: [{ kind: "five_hour", percent_used: 15, resets_at: null }],
    });
  });

  it("設定の不足、ログイン要求、原因不明を区別する", async () => {
    const { caps } = fakeCaps();
    const muse = sourceOf(MUSE_POOL_ID);
    const agy = sourceOf(ANTIGRAVITY_POOL_ID);
    expect(await readUsage(muse.measure, caps, { id: "missing" }, "")).toEqual({
      ok: false,
      reason: "configuration",
    });
    caps.processRun = async () => ({
      exitCode: 1,
      stdout: "",
      stderr: "Please log in",
      isStdoutTruncated: false,
      isStderrTruncated: false,
    });
    expect(await readUsage(agy.measure, caps, agy.agent, "")).toEqual({
      ok: false,
      reason: "unauthenticated",
    });
    expect(
      await readUsage(
        async () => {
          throw new Error("private detail");
        },
        caps,
        agy.agent,
        "",
      ),
    ).toEqual({ ok: false, reason: "unavailable" });
  });

  it("ブリーフに使用量と節約中を出す", () => {
    poolUsageEntry(CLAUDE_USAGE_POOL_ID).kind = "claude";
    poolUsageEntry(CLAUDE_USAGE_POOL_ID).usage = {
      windows: windows(3, 88),
      level: "save",
      measured_at: "x",
    };
    const lines = usageBriefLines(new Date("2026-11-30T01:00:00.000Z"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("- Claude の使用量：5時間 3%（4時間0分後に戻る）・1週間 88%");
    expect(lines[0]).toContain("節約中：新しい作業は自動割り当てへ");
  });

  it("ensureClaudeAgentIds は Claude の id が空のときだけ agent 一覧を読む", async () => {
    const { caps, calls } = fakeCaps();
    await ensureClaudeAgentIds(caps, "https://hub");
    expect(state.claudeAgentIds).toEqual(["mac-a"]);
    const reads = calls.length;
    await ensureClaudeAgentIds(caps, "https://hub");
    expect(calls.length).toBe(reads);
  });

  it("usageTicks は agent 一覧から Claude の id を更新し、全 source を測る", async () => {
    const { caps, calls } = fakeCaps();
    const out = await usageTicks(caps, "https://hub", new Date("2026-11-30T01:00:00.000Z"), {
      [CLAUDE_USAGE_POOL_ID]: async () => windows(3, 88),
      [MUSE_POOL_ID]: async () => [],
      [ANTIGRAVITY_POOL_ID]: async () => [],
    });
    expect(state.claudeAgentIds).toEqual(["mac-a"]);
    expect(out.wakes).toHaveLength(1);
    expect(puts(calls).some((c) => c.url.endsWith("/v1/pools/claude-subscription"))).toBe(true);
  });
});

function usageReply(lines: string[], extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: "result",
    local_command: "usage",
    num_turns: 0,
    is_error: false,
    result: lines.join("\n"),
    ...extra,
  });
}

describe("Claude Code の /usage", () => {
  it("年越しと正午、深夜を UTC で解釈する", () => {
    const raw = usageReply([
      "Current session: 3.5% used · resets Jan 1 at 12:05am (UTC)",
      "Current week (all models): 99% used · resets Jan 3 at 12pm (UTC)",
    ]);
    expect(parseClaudeUsage(raw, new Date("2026-12-31T22:29:00Z"))).toEqual([
      { kind: "five_hour", percent_used: 3.5, resets_at: "2027-01-01T00:05:00.000Z" },
      { kind: "seven_day", percent_used: 99, resets_at: "2027-01-03T12:00:00.000Z" },
    ]);
  });
  it("モデルの返答、異常値、解釈できないリセット時刻を計測結果にしない", () => {
    const row = "Current session: 2% used";
    for (const value of [
      "not JSON",
      usageReply([row], { num_turns: 1 }),
      usageReply([row], { local_command: null }),
      usageReply([row, row]),
      usageReply(["Current session: 101% used"]),
      usageReply([`${row} · resets tomorrow`]),
      usageReply(["Current week (Fable): 23% used"]),
    ])
      expect(parseClaudeUsage(value)).toEqual([]);
  });
  it("監視ではキーチェーンを開かずローカルコマンドを一度だけ使う", async () => {
    const { caps } = fakeCaps();
    const processRun = vi.fn(async () => ({
      exitCode: 0,
      stdout: usageReply(["Current session: 0% used"]),
      stderr: "",
      isStdoutTruncated: false,
      isStderrTruncated: false,
    }));
    caps.processRun = processRun;
    const src = sourceOf(CLAUDE_USAGE_POOL_ID);
    expect(await readUsage(src.measure, caps, src.agent, "")).toEqual({
      ok: true,
      windows: [{ kind: "five_hour", percent_used: 0, resets_at: null }],
    });
    expect(processRun).toHaveBeenCalledOnce();
    expect(processRun).toHaveBeenCalledWith(
      expect.arrayContaining(["-p", "/usage", "--no-session-persistence", "--strict-mcp-config"]),
      expect.objectContaining({ env: expect.objectContaining({ TZ: "UTC" }) }),
    );
  });
});

describe("G-15: 節約の間は Claude の Worker を新しく立てない", () => {
  const call = (input: Record<string, unknown>) => ({
    tool: "mcp__quartetto-conductor__qt_exec_start",
    input,
  });
  const ctx = { usageLevel: "save" as const, usageText: "1週間 88%", claudeAgentIds: ["mac-a"] };

  it("Claude の共有枠を止め、自動割り当てと他の契約を通す", () => {
    expect(checkG15(call({ agent_id: "mac-a" }), ctx)?.action).toBe("deny");
    expect(checkG15(call({}), ctx)).toBeNull();
    expect(checkG15(call({ agent_id: "muse" }), ctx)).toBeNull();
    expect(checkG15(call({ agent_id: "mac-a" }), { ...ctx, usageLevel: "ok" })).toBeNull();
    expect(checkG15({ tool: "Bash", input: { command: "ls" } }, ctx)).toBeNull();
  });

  it("使用量を無視する指示は新規起動の制限だけを外し、理由は引き続き確認する", () => {
    const granted = { ...ctx, usageGrantedUntil: 2000, nowMs: 1000 };
    expect(checkG15(call({ agent_id: "mac-a" }), granted)).toBeNull();
    expect(checkG17(call({ agent_id: "mac-a" }), granted)?.action).toBe("deny");
    expect(
      checkG17(call({ agent_id: "mac-a", claude_reason: "実行環境の指定あり" }), granted),
    ).toBeNull();
    expect(checkG15(call({ agent_id: "mac-a" }), { ...granted, nowMs: 2000 })?.action).toBe("deny");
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
      checkG15(call({ agent_id: "mac-a" }), { ...ctx, usageGrantedUntil: until, nowMs: at + 1 }),
    ).toBeNull();
    expect(
      checkG15(call({ agent_id: "mac-a" }), {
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

  it("初回失敗は契約を登録し、連続失敗では再登録せず最初の成功で復帰する", async () => {
    const { caps, calls } = museCaps();
    const start = Date.parse("2026-12-01T02:00:00Z");
    const tick = (n: number, values: UsageWindow[]) =>
      poolUsageTick(
        museSource,
        caps,
        "https://hub",
        new Date(start + n * museSource.measureEveryMs),
        async () => values,
      );
    await tick(0, []);
    await tick(1, []);
    expect(puts(calls).map((c) => c.body)).toEqual([
      {
        description: `${museSource.label} の契約枠`,
        capacity: null,
        paused_until: null,
        usage_failed_at: new Date(start).toISOString(),
        usage_failure: "invalid_response",
      },
    ]);
    expect(poolUsageEntry(MUSE_POOL_ID).usage).toBeNull();
    await tick(2, museWindows);
    expect(puts(calls)).toHaveLength(2);
    expect(puts(calls)[1]?.body).toEqual({
      usage: expect.objectContaining({ windows: museWindows }),
    });
    expect(poolUsageEntry(MUSE_POOL_ID).failedAt).toBeNull();
  });

  it("失敗通知を保存できなければ次の測定で再び登録する", async () => {
    const { caps, calls } = museCaps();
    const fetch = caps.fetch;
    let offline = true;
    caps.fetch = async (url, init) => {
      if (init.method === "PUT" && offline) return { ok: false, status: 503, text: "{}" };
      return fetch(url, init);
    };
    const now = new Date("2026-12-01T02:00:00Z");
    const tick = (at: Date) => poolUsageTick(museSource, caps, "https://hub", at, async () => []);
    await tick(now);
    expect(poolUsageEntry(MUSE_POOL_ID).poolKnown).toBe(false);
    offline = false;
    await tick(new Date(+now + museSource.measureEveryMs));
    expect(puts(calls)[0]?.body).toMatchObject({
      description: `${museSource.label} の契約枠`,
      usage_failure: "invalid_response",
    });
  });

  it("測って muse pool に書き、間隔内は測り直さない。止める・起こすはしない", async () => {
    const { caps, calls } = museCaps();
    const now = new Date("2026-12-01T02:00:00.000Z");
    let measured = 0;
    const measure = async () => {
      measured++;
      return museWindows;
    };
    const first = await poolUsageTick(museSource, caps, "https://hub", now, measure);
    expect(first.reported).toBe(true);
    expect(first.wake).toBeNull();
    expect(measured).toBe(1);
    const put = puts(calls).find((c) => c.url.endsWith("/v1/pools/muse-subscription"));
    expect(put).toBeTruthy();
    // まだ無い pool なので容量と止める期限を明示して作るが、止めはしない (paused_until は null)
    expect(put?.body).toMatchObject({ capacity: null, paused_until: null });
    expect((put?.body.usage as PoolUsage).level).toBe("ok");
    expect((put?.body.usage as PoolUsage).windows).toEqual(museWindows);
    expect(usageBriefLines(now).join("")).toContain("追加トークンで継続可能");
    const skipped = await poolUsageTick(
      museSource,
      caps,
      "https://hub",
      new Date(now.getTime() + 1000),
      measure,
    );
    expect(skipped.reported).toBe(false);
    expect(measured).toBe(1);
  });

  it("既定の測り方は muse agent のホスト (config.ssh_host) を使う", async () => {
    const { caps } = museCaps();
    const commands: string[][] = [];
    caps.processRun = (async (argv: string[]) => {
      commands.push(argv);
      return { exitCode: 0, stdout: JSON.stringify({ windows: museWindows }), stderr: "" };
    }) as Caps["processRun"];
    expect(await museSource.measure(caps, museSource.agent, "https://hub")).toEqual(museWindows);
    expect(commands[0]?.slice(0, 2)).toEqual(["ssh", "mac-b"]);
  });

  it("control_host が指すホストで使用量を測り、取得できないときは別のホストで代用しない", async () => {
    const { caps } = museCaps();
    const commands: string[][] = [];
    caps.fetch = async (url) => {
      expect(url).toBe("https://hub/v1/hosts");
      return {
        status: 200,
        ok: true,
        text: JSON.stringify({ items: [{ id: "mac-b", config: { ssh_host: "mac-b.relay" } }] }),
      };
    };
    caps.processRun = (async (argv: string[]) => {
      commands.push(argv);
      return { exitCode: 0, stdout: JSON.stringify({ windows: museWindows }), stderr: "" };
    }) as Caps["processRun"];
    const agent = { id: "muse", kind: "muse", config: { control_host: "mac-b" } };
    expect(await museSource.measure(caps, agent, "https://hub")).toEqual(museWindows);
    expect(commands[0]?.slice(0, 2)).toEqual(["ssh", "mac-b.relay"]);
    await expect(
      museSource.measure(
        caps,
        { ...agent, config: { control_host: "missing", ssh_host: "mac-a" } },
        "https://hub",
      ),
    ).rejects.toThrow("missing");
    expect(commands).toHaveLength(1);
  });

  it("muse agent の config.ssh_host が無ければ、既定の測り方は mac-a を補わずに誤りにする", async () => {
    await expect(
      museSource.measure(
        {} as Caps,
        { id: "muse-browser", kind: "muse", config: {} },
        "https://hub",
      ),
    ).rejects.toThrow("agent muse-browser の config.ssh_host がありません");
  });

  it("muse agent が居なければ既定の測り方は空を返し、何も書かない", async () => {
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

  it("agy の agent が居なければ既定の測り方は空を返す", async () => {
    expect(usageSources([{ id: "claude", kind: "claude-local" }]).map((s) => s.kind)).toEqual([
      "claude",
    ]);
  });

  it("既定の測り方は Conductor の台で agy usage を流し、agent のモデルの組を読む", async () => {
    const argvs: string[][] = [];
    const caps = {
      processRun: async (argv: string[]) => {
        argvs.push(argv);
        return { exitCode: 0, stdout: agyOut, stderr: "" };
      },
    } as unknown as Caps;
    const out = await sourceOf(ANTIGRAVITY_POOL_ID).measure(
      caps,
      { id: "antigravity", kind: "antigravity", config: { model: "gpt-6" } },
      "https://hub",
    );
    expect(argvs[0]?.join(" ")).toContain("agy usage --json");
    expect(out.map((w) => w.percent_used)).toEqual([50, 0]);
  });
});

it("同じ使用率でも観測だけの契約には停止も配分指示も出さない", () => {
  const now = new Date("2026-11-30T01:00:00Z");
  const usage: PoolUsage = {
    windows: windows(100, 10),
    level: "stop",
    measured_at: now.toISOString(),
  };
  expect(usageDecision("claude", null, usage, false, null, now)).toMatchObject({
    pausedUntil: FIVE,
    attention: true,
  });
  expect(usageDecision("antigravity", null, usage, false, null, now)).toEqual({});
  expect(usageDecision("muse", null, usage, false, null, now)).toEqual({});
});

it("計測対象の全種類で実行と使用量の両方の処理を解決できる", () => {
  const agents = METERED_KINDS.map((kind) => ({ kind, id: kind }));
  const sources = usageSources(agents);
  expect(sources.map((s) => s.kind)).toEqual(METERED_KINDS);
  for (const source of sources) {
    expect(source.measure).toBeTypeOf("function");
    expect(
      createAdapter({} as Caps, source.kind === "claude" ? "claude-local" : source.kind),
    ).not.toBeNull();
  }
});

it("Muse の応答待ちでも Claude の通知を渡し、同じ枠は重ねずにほかの枠を再測定する", async () => {
  state.poolUsage = {};
  const { caps } = fakeCaps();
  const fetch = caps.fetch;
  caps.fetch = async (url, init) =>
    url.endsWith("/agents")
      ? { ok: true, status: 200, text: JSON.stringify({ items: [{ id: "muse", kind: "muse" }] }) }
      : fetch(url, init);
  let finish!: (windows: UsageWindow[]) => void;
  const pending = new Promise<UsageWindow[]>((resolve) => {
    finish = resolve;
  });
  const slow = vi.fn(() => pending);
  const quick = vi.fn(async () => windows(85, 20));
  const report = vi.fn(async () => {});
  const tick = (time: number) =>
    usageTicks(
      caps,
      "https://hub",
      new Date(time),
      { [CLAUDE_USAGE_POOL_ID]: quick, [MUSE_POOL_ID]: slow },
      report,
    );
  const start = Date.parse("2026-11-30T01:00:00Z");
  const first = tick(start);
  await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
  await tick(start + AGENT_CATALOG.muse.usage.measureEveryMs);
  expect(quick).toHaveBeenCalledTimes(2);
  expect(slow).toHaveBeenCalledTimes(1);
  finish([]);
  await first;
  await tick(start + 2 * AGENT_CATALOG.muse.usage.measureEveryMs);
  expect(slow).toHaveBeenCalledTimes(2);
});
