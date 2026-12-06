import { describe, expect, it } from "vitest";
import { checkG11 } from "../src/guards.js";
import {
  pollVerifyResult,
  resultFromRecord,
  runCiVerify,
  verifyBranchForSha,
} from "../src/verify-ci.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";

describe("verifyBranchForSha / resultFromRecord", () => {
  it("一時ブランチは verify/<sha>", () => {
    expect(verifyBranchForSha(SHA)).toBe(`verify/${SHA}`);
  });
  it("passed は allow、failed は段と末尾を返し、pending は未決定", () => {
    expect(resultFromRecord({ status: "passed" })).toEqual({ ok: true, stage: "", tail: "" });
    expect(resultFromRecord({ status: "failed", stage: "test", tail: "1 failed" })).toEqual({
      ok: false,
      stage: "test",
      tail: "1 failed",
    });
    expect(resultFromRecord({ status: "pending" })).toBeNull();
    expect(resultFromRecord({ status: "unknown" })).toBeNull();
  });
  it("check_suite だけの記録 (段なし) でも passed・failed になる", () => {
    expect(resultFromRecord({ status: "passed", stage: "", tail: "" })).toEqual({
      ok: true,
      stage: "",
      tail: "",
    });
    const tail = `https://github.com/sample-team/quartetto/commit/${SHA}/checks で段を見る`;
    const failed = resultFromRecord({ status: "failed", stage: "", tail });
    expect(failed?.ok).toBe(false);
    expect(failed?.tail).toBe(tail);
  });
});

describe("pollVerifyResult", () => {
  it("決まるまで Hub の読み口を見続ける", async () => {
    const records = [{ status: "unknown" }, { status: "pending" }, { status: "passed" }];
    let t = 0;
    const r = await pollVerifyResult({
      fetchRecord: async () => records.shift() ?? { status: "passed" },
      sleep: async (ms) => {
        t += ms;
      },
      now: () => t,
      timeoutMs: 60_000,
      intervalMs: 10_000,
    });
    expect(r.ok).toBe(true);
  });
  it("時間切れは refusal で断る", async () => {
    let t = 0;
    const r = await pollVerifyResult({
      fetchRecord: async () => ({ status: "pending" }),
      sleep: async (ms) => {
        t += ms;
      },
      now: () => t,
      timeoutMs: 30_000,
      intervalMs: 10_000,
    });
    expect(r.ok).toBe(false);
    expect(r.refusal).toContain("終わりませんでした");
  });
  it("Hub に届かないまま時間切れなら、その旨の refusal", async () => {
    let t = 0;
    const r = await pollVerifyResult({
      fetchRecord: async () => {
        throw new Error("hub_unreachable");
      },
      sleep: async (ms) => {
        t += ms;
      },
      now: () => t,
      timeoutMs: 30_000,
      intervalMs: 10_000,
    });
    expect(r.refusal).toContain("Hub から読めませんでした");
  });
});

describe("runCiVerify", () => {
  function fakeRun(pushOk = true) {
    const calls: string[][] = [];
    const run = (async (argv: string[]) => {
      calls.push(argv);
      if (argv[1] === "rev-parse") return { exitCode: 0, stdout: `${SHA}\n`, stderr: "" };
      if (argv[1] === "push" && argv[2] === "origin" && argv[3]?.startsWith("HEAD:")) {
        return { exitCode: pushOk ? 0 : 1, stdout: "", stderr: "rejected" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }) as never;
    return { run, calls };
  }
  const fetchPassed = (async () => ({
    status: 200,
    ok: true,
    text: JSON.stringify({ status: "passed", stage: "", tail: "" }),
  })) as never;

  it("HEAD を一時ブランチへ push し、通過したら消す", async () => {
    const { run, calls } = fakeRun();
    const r = await runCiVerify({ run, fetch: fetchPassed, hubUrl: "https://hub.example/v1/" });
    expect(r.ok).toBe(true);
    expect(calls[1]).toEqual(["git", "push", "origin", `HEAD:refs/heads/verify/${SHA}`]);
    expect(calls.at(-1)).toEqual(["git", "push", "origin", "--delete", `verify/${SHA}`]);
  });

  it("一時ブランチへの push が失敗したら始めずに断る", async () => {
    const { run, calls } = fakeRun(false);
    const r = await runCiVerify({ run, fetch: fetchPassed, hubUrl: "https://hub.example/v1/" });
    expect(r.ok).toBe(false);
    expect(r.refusal).toContain("push に失敗");
    expect(calls).toHaveLength(2);
  });

  it("失敗の記録は段と末尾を返し、ブランチは消す", async () => {
    const { run, calls } = fakeRun();
    const fetchFailed = (async () => ({
      status: 200,
      ok: true,
      text: JSON.stringify({ status: "failed", stage: "lint", tail: "biome error" }),
    })) as never;
    const r = await runCiVerify({ run, fetch: fetchFailed, hubUrl: "https://hub.example/v1/" });
    expect(r).toEqual({ ok: false, stage: "lint", tail: "biome error" });
    expect(calls.at(-1)?.[3]).toBe("--delete");
  });

  it("G-11 は refusal をそのまま deny に使う", async () => {
    const d = await checkG11(
      { tool: "Bash", input: { command: "git push origin main" } },
      {
        runVerify: async () => ({
          ok: false,
          stage: "時間切れ",
          tail: "",
          refusal: "時間切れです",
        }),
      },
    );
    expect(d).toEqual({ action: "deny", reason: "時間切れです (G-11)" });
  });
});
