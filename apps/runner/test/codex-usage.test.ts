import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_CATALOG } from "@quartetto/core/pure/agent-catalog";
import { usageWindowLabel } from "@quartetto/core/pure/usage";
import { beforeEach, expect, it, vi } from "vitest";
import { parseCodexUsage, readCodexUsage } from "../src/adapters/codex-usage.js";
import { readUsage } from "../src/adapters/usage-common.js";
import type { AgentSummary } from "../src/adapters/usage-common.js";
import { usageSources } from "../src/adapters/usage.js";
import type { Caps } from "../src/caps.js";
import { state } from "../src/state.js";
import { usageTicks } from "../src/usage-scheduler.js";

const { poolId, measureEveryMs } = AGENT_CATALOG.codex.usage;
const agent = {
  id: "local-codex",
  kind: "codex",
  pool_id: poolId,
  config: { cli_path: "/opt/Tools/Codex CLI" },
};
const week = { usedPercent: 71, windowDurationMins: 10080, resetsAt: 1800000000 };
const five = { usedPercent: 0, windowDurationMins: 300, resetsAt: null };
const single = { rateLimits: { limitId: "codex", primary: week, secondary: null } };
const expected = {
  kind: "seven_day",
  percent_used: 71,
  resets_at: new Date(1800000000000).toISOString(),
};

beforeEach(() => {
  state.poolUsage = {};
});

it("週間枠だけの primary とリセット時刻の秒を読む", () => {
  expect(parseCodexUsage(single)).toEqual([expected]);
});

it("複数の契約のうち codex の2期間を優先して読み、0%を保持する", () => {
  expect(
    parseCodexUsage({
      ...single,
      rateLimitsByLimitId: { other: { primary: week }, codex: { primary: five, secondary: week } },
    }),
  ).toEqual([{ kind: "five_hour", percent_used: 0, resets_at: null }, expected]);
  expect(parseCodexUsage({ rateLimits: { limitId: "other", primary: week } })).toEqual([]);
});

it("不明な期間を5時間と決めつけず、不正な値を0%に変換しない", () => {
  const read = (primary: object) => parseCodexUsage({ rateLimits: { primary } });
  for (const usedPercent of [null, "42", -1, 101, Number.NaN])
    expect(read({ usedPercent })).toEqual([]);
  expect(read({ usedPercent: 3, resetsAt: Number.POSITIVE_INFINITY })[0]?.resets_at).toBeNull();
  const kind = read({ ...five, windowDurationMins: 15 })[0]?.kind;
  expect(usageWindowLabel(kind ?? "")).toBe("15分");
  expect(parseCodexUsage({ rateLimitsByLimitId: {} })).toEqual([]);
});

it("有効な Codex がある場合だけ、登録した枠を一度測る", () => {
  const codex = (...agents: AgentSummary[]) =>
    usageSources(agents).filter((s) => s.kind === "codex");
  expect(codex()).toHaveLength(0);
  expect(usageSources([{ ...agent, enabled: false }]).some((s) => s.kind === "codex")).toBe(false);
  const sources = codex(
    { ...agent, pool_id: "work-plan" },
    { ...agent, id: "b", pool_id: "work-plan" },
  );
  expect(sources).toHaveLength(1);
  expect(sources[0]?.poolId).toBe("work-plan");
});

it("測定の失敗を分類し、コマンド出力を結果に含めない", async () => {
  for (const [exitCode, stdout, reason] of [
    [1, JSON.stringify(single), "command_failed"],
    [77, "", "unauthenticated"],
    [124, "", "timeout"],
    [127, "", "configuration"],
    [65, "", "invalid_response"],
    [0, "invalid", "invalid_response"],
    [0, "{}", "invalid_response"],
  ] as const) {
    const caps = { processRun: async () => ({ exitCode, stdout }) } as unknown as Caps;
    expect(await readUsage(readCodexUsage, caps, agent, "")).toEqual({ ok: false, reason });
  }
});

it("100%でも通知・自動停止をせず、手動の停止や直前の測定結果を上書きしない", async () => {
  const now = new Date("2026-12-13T00:00:00Z");
  const writes: unknown[] = [];
  const processRun = vi
    .fn()
    .mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({ rateLimits: { primary: { ...week, usedPercent: 100 } } }),
    })
    .mockRejectedValueOnce(new Error("timeout"));
  const fetch = vi.fn(async (url: string, init: { method: string; body?: string }) => {
    if (init.method !== "GET") writes.push({ url, body: JSON.parse(init.body ?? "{}") });
    const items = url.endsWith("/agents")
      ? [agent]
      : [
          { id: poolId, paused_until: "2027-01-01T00:00:00Z" },
          {
            id: AGENT_CATALOG.claude.usage.poolId,
            usage_failed_at: now.toISOString(),
            usage_failure: "invalid_response",
          },
        ];
    return { ok: true, status: 200, text: JSON.stringify({ items }) };
  });
  const caps = { processRun, fetch } as unknown as Caps;
  const tick = (ms: number) =>
    usageTicks(caps, "https://hub", new Date(now.getTime() + ms), {
      [AGENT_CATALOG.claude.usage.poolId]: async () => [],
    });
  expect(await tick(0)).toContainEqual({ status: "fulfilled", value: { reported: true } });
  expect(writes).toEqual([
    {
      url: `https://hub/v1/pools/${poolId}`,
      body: {
        usage: {
          level: "stop",
          windows: [{ ...expected, percent_used: 100 }],
          measured_at: now.toISOString(),
        },
      },
    },
  ]);
  expect(processRun.mock.calls[0]?.[0].at(-1)).toBe(agent.config.cli_path);
  await tick(measureEveryMs - 1);
  expect(processRun).toHaveBeenCalledTimes(1);
  await tick(measureEveryMs);
  expect(processRun).toHaveBeenCalledTimes(2);
  expect(writes[1]).toEqual({
    url: `https://hub/v1/pools/${poolId}`,
    body: {
      usage_failure: "timeout",
      usage_failed_at: new Date(+now + measureEveryMs).toISOString(),
    },
  });
  expect(state.poolUsage[poolId]?.usage?.measured_at).toBe(now.toISOString());
  processRun.mockResolvedValueOnce({
    exitCode: 0,
    stdout: JSON.stringify({ rateLimits: { primary: { ...week, usedPercent: 100 } } }),
  });
  await tick(2 * measureEveryMs);
  expect(writes[2]).toMatchObject({
    body: {
      usage: { measured_at: new Date(+now + 2 * measureEveryMs).toISOString(), level: "stop" },
    },
  });
});

it("実際の標準入出力で初期化後に上限だけを問い合わせ、途中の通知を読み飛ばす", async () => {
  const work = mkdtempSync(join(tmpdir(), "quartetto-codex-"));
  const cli = join(work, "Codex CLI");
  try {
    writeFileSync(
      cli,
      `#!/usr/bin/env python3
import sys, json
assert sys.argv[1:] == ["app-server"]
init = json.loads(input())
assert init["method"] == "initialize"
print(json.dumps({"id":init["id"],"result":{}}), flush=True)
assert json.loads(input())["method"] == "initialized"
request = json.loads(input())
assert request["method"] == "account/rateLimits/read"
print(json.dumps({"method":"account/updated","params":{}}))
print(json.dumps({"id":request["id"],"result":${JSON.stringify({ rateLimits: { primary: week } })}}), flush=True)
`,
      { mode: 0o700 },
    );
    const caps = {
      processRun: async ([cmd, ...args]: string[]) => ({
        stdout: execFileSync(cmd as string, args, { encoding: "utf8", timeout: 4000 }),
        exitCode: 0,
      }),
    } as unknown as Caps;
    expect(await readCodexUsage(caps, { ...agent, config: { cli_path: cli } }, "")).toEqual([
      expected,
    ]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
