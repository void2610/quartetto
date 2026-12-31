import { AGENT_CATALOG } from "@quartetto/core/pure/agent-catalog";
import {
  type PoolUsage,
  USAGE_REPORT_EVERY_MS,
  type UsageWindow,
} from "@quartetto/core/pure/usage";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseAgyUsage } from "../src/adapters/antigravity-usage.js";
import { parseClaudeUsage } from "../src/adapters/claude-usage.js";
import { parseQtMuseUsage, readMuseUsage } from "../src/adapters/muse-usage.js";
import { UsageBusy, readUsage } from "../src/adapters/usage-common.js";
import { usageSources } from "../src/adapters/usage.js";
import type { Caps, HubFetch } from "../src/caps.js";
import { state } from "../src/state.js";
import { poolUsageTick, usageTicks } from "../src/usage-scheduler.js";
import { loadUsage, poolUsageEntry } from "../src/usage-store.js";

const CLAUDE_USAGE_POOL_ID = AGENT_CATALOG.claude.usage.poolId;

const { poolId: ANTIGRAVITY_POOL_ID } = AGENT_CATALOG.antigravity.usage;
const { poolId: MUSE_POOL_ID } = AGENT_CATALOG.muse.usage;
const USAGE_MEASURE_EVERY_MS = AGENT_CATALOG.claude.usage.measureEveryMs;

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
    { id: "claude", kind: "claude" },
    { id: "muse-browser", kind: "muse", config: { ssh_host: "mac-b" } },
    { id: "agy", kind: "antigravity" },
  ]).find((x) => x.poolId === poolId);
  if (!s) throw new Error(`source not found: ${poolId}`);
  return s;
};

describe("Claude の契約枠の使用量", () => {
  beforeEach(() => {
    state.poolUsage = {};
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
      await loadUsage(caps, "https://hub", CLAUDE_USAGE_POOL_ID);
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
    expect(puts(calls).at(-1)?.body).toMatchObject({
      usage_paused_until: WEEK,
      usage: { level: "stop", paused_by_usage: true },
    });
    now = new Date(now.getTime() + USAGE_MEASURE_EVERY_MS);
    const back = await tick(caps, now, async () => windows(3, 90));
    expect(puts(calls).at(-1)?.body.usage_paused_until).toBeNull();
    expect(puts(calls).at(-1)?.body.usage).not.toHaveProperty("paused_by_usage");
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
    expect(out).toEqual({ reported: false });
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

  it("Claude はログイン切れを認証エラーとして返す", async () => {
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
  });

  it("Claude は未ログイン時のセッション集計だけの応答を認証エラーとして返す", async () => {
    const { caps } = fakeCaps();
    const reply = (stdout: string) => ({
      exitCode: 0,
      stdout,
      stderr: "",
      isStdoutTruncated: false,
      isStderrTruncated: false,
    });
    const summary = usageReply([
      "Estimated cost:        $0.0000",
      "Total duration (API):  0s",
      "Total duration (wall): 0s",
      "Total code changes:    0 lines added, 0 lines removed",
      "Usage:                 0 input, 0 output, 0 cache read, 0 cache write",
    ]);
    let auth = () => reply(JSON.stringify({ loggedIn: false, authMethod: "none" }));
    caps.processRun = async (argv: readonly string[]) =>
      argv.includes("auth") ? auth() : reply(summary);
    const measure = () => readUsage(claudeSource.measure, caps, claudeSource.agent, "https://hub");
    expect(await measure()).toEqual({ ok: false, reason: "unauthenticated" });
    auth = () => reply(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));
    expect(await measure()).toEqual({ ok: false, reason: "invalid_response" });
    auth = () => {
      throw new Error("auth status failed");
    };
    expect(await measure()).toEqual({ ok: false, reason: "invalid_response" });
    auth = () => reply("not json");
    expect(await measure()).toEqual({ ok: false, reason: "invalid_response" });
    // 未ログインの auth status は終了コード1でも loggedIn: false を返す。
    auth = () => ({ ...reply(JSON.stringify({ loggedIn: false })), exitCode: 1 });
    expect(await measure()).toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("Claude ははっきりログインを求める応答を auth status の結果で変えない", async () => {
    const { caps } = fakeCaps();
    const reply = (stdout: string, stderr = "", exitCode = 0) => ({
      exitCode,
      stdout,
      stderr,
      isStdoutTruncated: false,
      isStderrTruncated: false,
    });
    let authCalls = 0;
    let usage = reply(usageReply(["Not logged in · run /login"]), "", 1);
    caps.processRun = async (argv: readonly string[]) => {
      if (!argv.includes("auth")) return usage;
      authCalls++;
      return reply(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));
    };
    const measure = () => readUsage(claudeSource.measure, caps, claudeSource.agent, "https://hub");
    expect(await measure()).toEqual({ ok: false, reason: "unauthenticated" });
    usage = reply("", "Not logged in. Run /login", 1);
    expect(await measure()).toEqual({ ok: false, reason: "unauthenticated" });
    usage = reply(usageReply(["Estimated cost:        $0.0000"]), "Not logged in", 1);
    expect(await measure()).toEqual({ ok: false, reason: "unauthenticated" });
    expect(authCalls).toBe(0);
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
});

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

  it("サインイン切れはログインが必要な失敗とし、送信中で塞がっているときは失敗にせず次の巡回で測り直す", async () => {
    let stdout = JSON.stringify({ state: "sign_in_required", error: "x" });
    const { caps, calls } = museCaps();
    caps.processRun = async () => ({
      exitCode: 1,
      stdout,
      stderr: "",
      isStdoutTruncated: false,
      isStderrTruncated: false,
    });
    const agent = { id: "muse-browser", config: { ssh_host: "mac-b" } };
    expect(await readUsage(readMuseUsage, caps, agent, "https://hub")).toEqual({
      ok: false,
      reason: "unauthenticated",
    });
    stdout = JSON.stringify({ state: "busy", busy_reason: "profile_lock" });
    expect(await readUsage(readMuseUsage, caps, agent, "https://hub")).toEqual({
      ok: false,
      busy: true,
    });
    const now = new Date("2026-12-01T02:00:00Z");
    await poolUsageTick(museSource, caps, "https://hub", now, async () => {
      throw new UsageBusy();
    });
    expect(puts(calls)).toEqual([]);
    expect(poolUsageEntry(MUSE_POOL_ID).measuredAt).toBeNull();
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
    expect(measured).toBe(1);
    const put = puts(calls).find((c) => c.url.endsWith("/v1/pools/muse-subscription"));
    expect(put).toBeTruthy();
    // まだ無い pool なので容量と止める期限を明示して作るが、止めはしない (paused_until は null)
    expect(put?.body).toMatchObject({ capacity: null, paused_until: null });
    expect((put?.body.usage as PoolUsage).level).toBe("ok");
    expect((put?.body.usage as PoolUsage).windows).toEqual(museWindows);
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
    expect(usageSources([{ id: "claude", kind: "claude" }]).map((s) => s.kind)).toEqual(["claude"]);
    expect(usageSources([])).toEqual([]);
    expect(usageSources([{ id: "off", kind: "claude", enabled: false }])).toEqual([]);
  });

  it("既定の測り方は 監視端末で agy usage を流し、agent のモデルの組を読む", async () => {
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
