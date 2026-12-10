// GitHub の API の上限を、gh の認証切れや「コミットが見つからない」と読み違えない
import type { LeaseWithContext } from "@quartetto/core/pure/executor";
import { beforeEach, describe, expect, it } from "vitest";
import type { Caps, HubFetch, ProcessRun, ToolCall } from "../src/caps.js";
import {
  isRateLimitDetail,
  parseGhShellState,
  parseRateLimit,
} from "../src/executors/gh-rate-limit.js";
import { createGithubReader } from "../src/executors/github.js";
import { verifyFinished } from "../src/executors/verify.js";
import { sweepStaleHosts } from "../src/host-sweep.js";
import { state } from "../src/state.js";
import { EXECUTOR_CONFIG } from "./fixtures.js";

type RunResult = Awaited<ReturnType<ProcessRun>>;
const result = (exitCode: number, stdout: string, stderr = ""): RunResult => ({
  exitCode,
  stdout,
  stderr,
  isStdoutTruncated: false,
  isStderrTruncated: false,
});
const noMcp: ToolCall = async (input) => {
  throw new Error(`no tool named ${input.tool}`);
};

const RESET = Math.floor(Date.now() / 1000) + 1800;
const LIMIT_ERR = "gh: API rate limit exceeded for user ID 1. (HTTP 403)";
const rateLimitJson = JSON.stringify({ resources: { core: { remaining: 0, reset: RESET } } });

/** 上限の最中の gh: コミットの読み取りは 403、rate_limit は通る */
function limitedRun(calls: string[][] = []): ProcessRun {
  return (async (argv: string[]) => {
    calls.push(argv);
    return argv[2] === "rate_limit" ? result(0, rateLimitJson) : result(1, "", LIMIT_ERR);
  }) as unknown as ProcessRun;
}

describe("上限の見分け", () => {
  it("上限の文だけを上限とし、権限の 403・404・認証切れは上限にしない", () => {
    expect(isRateLimitDetail(LIMIT_ERR)).toBe(true);
    expect(isRateLimitDetail("gh: You have exceeded a secondary rate limit (HTTP 403)")).toBe(true);
    expect(isRateLimitDetail("gh: Too Many Requests (HTTP 429)")).toBe(true);
    expect(isRateLimitDetail("gh: Resource not accessible by integration (HTTP 403)")).toBe(false);
    expect(isRateLimitDetail("gh: Not Found (HTTP 404)")).toBe(false);
    expect(isRateLimitDetail("To get started with GitHub CLI, please run: gh auth login")).toBe(
      false,
    );
  });

  it("rate_limit の JSON と、見回りのシェルの出力を読む", () => {
    expect(parseRateLimit(JSON.parse(rateLimitJson))).toEqual({
      remaining: 0,
      resetAt: RESET * 1000,
    });
    expect(parseRateLimit({})).toBeNull();
    expect(parseGhShellState("GH_OK")).toEqual({ kind: "ok" });
    expect(parseGhShellState("GH_NG")).toEqual({ kind: "ng" });
    expect(parseGhShellState(`GH_LIMIT ${RESET}\n`)).toEqual({
      kind: "limit",
      resetAt: RESET * 1000,
    });
    expect(parseGhShellState("")).toBeNull();
  });
});

describe("reader は上限を rate_limited で返す", () => {
  it("403 の上限は戻る時刻つきの rate_limited、404 は not_found のまま", async () => {
    const read = await createGithubReader(noMcp, limitedRun()).getCommit("o", "r", "aaaa1111");
    expect(read).toMatchObject({ found: false, reason: "rate_limited", resetAt: RESET * 1000 });
    const nf = (async () => result(1, "", "gh: Not Found (HTTP 404)")) as unknown as ProcessRun;
    expect(await createGithubReader(noMcp, nf).getCommit("o", "r", "aaaa1111")).toMatchObject({
      reason: "not_found",
    });
  });
});

describe("報告の確かめ (EX-05)", () => {
  const ctx: LeaseWithContext = {
    lease: {
      id: "lse_0123456789abcdef",
      executor_id: "cloud",
      task_id: "tsk_0123456789abcdef",
      external_ref: { session_id: "s", brief_branch: "main", brief_pr: "none" },
    },
    executor: { id: "cloud", kind: "claude-cloud", capabilities: [], config: {} },
    project: {
      id: "demo",
      repo: "https://github.com/sample-team/demo",
      config: { branch_policy: { mode: "direct", base: "main" } },
    },
    task: { id: "tsk_0123456789abcdef", title: "直す" },
  };
  const report = [
    "```qt-report",
    JSON.stringify({
      lease_id: "lse_0123456789abcdef",
      task_id: "tsk_0123456789abcdef",
      status: "done",
      summary: "直しました",
      branch: "main",
      questions: [],
      artifacts: [{ kind: "commit", ref: "85b7cc8" }],
    }),
    "```",
  ].join("\n");

  beforeEach(() => {
    state.ghRateLimitUntil = null;
  });

  it("上限で読めないときは needs_input にせず、確かめを延ばして上限を控える", async () => {
    const status = await verifyFinished(noMcp, ctx, report, limitedRun());
    expect(status.state).toBe("working");
    expect(state.ghRateLimitUntil).toBe(RESET * 1000);
  });

  it("上限の最中は GitHub を叩かない。戻ったあとは確かめ直して finished になる", async () => {
    state.ghRateLimitUntil = Date.now() + 60_000;
    const calls: string[][] = [];
    expect((await verifyFinished(noMcp, ctx, report, limitedRun(calls))).state).toBe("working");
    expect(calls).toHaveLength(0);

    state.ghRateLimitUntil = Date.now() - 1;
    const ok = (async (argv: string[]) =>
      argv[2]?.startsWith("repos/sample-team/demo/commits?")
        ? result(0, JSON.stringify([{ sha: "85b7cc8" }]))
        : result(1, "", "x")) as unknown as ProcessRun;
    expect((await verifyFinished(noMcp, ctx, report, ok)).state).toBe("finished");
    expect(state.ghRateLimitUntil).toBeNull();
  });

  it("本当に無いコミットは今までどおり EX-05 の needs_input", async () => {
    const run = (async (argv: string[]) =>
      argv[2]?.startsWith("repos/sample-team/demo/commits?")
        ? result(0, JSON.stringify([{ sha: "ffff0000" }]))
        : result(0, JSON.stringify({ parents: [] }))) as unknown as ProcessRun;
    const status = await verifyFinished(noMcp, ctx, report, run);
    expect(status.state).toBe("needs_input");
    if (status.state === "needs_input") expect(status.questions.join(" ")).toContain("EX-05");
  });

  it("上限でない 403 (権限) は確認できませんでした、のまま needs_input", async () => {
    const run = (async () =>
      result(1, "", "gh: Resource not accessible (HTTP 403)")) as unknown as ProcessRun;
    expect((await verifyFinished(noMcp, ctx, report, run)).state).toBe("needs_input");
  });
});

describe("見回りの認証の確かめ", () => {
  beforeEach(() => {
    state.hostSweptAt = null;
  });

  function sweepWith(shellOut: string) {
    const fetch = (async (url: string) => ({
      ok: true,
      status: 200,
      text: JSON.stringify(
        url.includes("/v1/leases")
          ? { items: [] }
          : {
              items: [
                {
                  id: "mac-a",
                  start: "relay",
                  labels: ["tool:claude"],
                  enabled: true,
                  config: { ...EXECUTOR_CONFIG["claude-local"], ssh_host: "mac-a" },
                },
                {
                  id: "mac-b",
                  start: "relay",
                  labels: ["tool:claude"],
                  enabled: true,
                  config: { ...EXECUTOR_CONFIG["claude-local"], ssh_host: "mac-b" },
                },
              ],
            },
      ),
    })) as unknown as HubFetch;
    const caps = {
      fetch,
      selfHost: async () => ({ relayHost: "mac-a", hostname: "mac-a-server" }),
      processRun: async (argv: string[]) => {
        const line = argv.join(" ");
        return result(0, line.includes("gh auth status") ? shellOut : "");
      },
    } as unknown as Caps;
    return sweepStaleHosts(caps, "https://hub", 9_000_000);
  }

  it("上限なら認証切れにせず、戻る時刻を返す", async () => {
    const out = await sweepWith(`GH_LIMIT ${RESET}`);
    expect(out.ghBroken).toEqual([]);
    expect(out.ghRepaired).toEqual([]);
    expect(out.ghRateLimitedUntil).toBe(RESET * 1000);
  });

  it("本当の認証切れ (GH_NG) は今までどおり broken", async () => {
    const out = await sweepWith("GH_NG");
    expect(out.ghBroken.sort()).toEqual(["mac-a", "mac-b"]);
    expect(out.ghRateLimitedUntil).toBeNull();
  });
});
