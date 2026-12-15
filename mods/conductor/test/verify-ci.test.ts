import { checkG11 } from "@quartetto/core/pure/guards";
import { describe, expect, it } from "vitest";
import {
  VERIFY_STALE_MS,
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

describe("runCiVerify", () => {
  // 接続設定の URL は /v1 を含まない
  const HUB = "https://hub.example";
  function fakeRun(pushOk = true) {
    const calls: string[][] = [];
    const run = (async (argv: string[]) => {
      calls.push(argv);
      if (argv[1] === "rev-parse") return { exitCode: 0, stdout: `${SHA}\n`, stderr: "" };
      if (argv[1] === "push" && argv[2] === "origin" && argv[3]?.startsWith(`${SHA}:`)) {
        return { exitCode: pushOk ? 0 : 1, stdout: "", stderr: "rejected" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }) as never;
    return { run, calls };
  }
  function fetchStatus(body: Record<string, string>) {
    return (async () => ({ status: 200, ok: true, text: JSON.stringify(body) })) as never;
  }
  const pushes = (calls: string[][]) => calls.filter((c) => c[1] === "push");

  it.each(["pending", "failed", "passed", "unknown"])(
    "照会専用なら %s でも一時ブランチを作成・削除しない",
    async (status) => {
      const { run, calls } = fakeRun();
      const result = await runCiVerify({
        run,
        fetch: fetchStatus({ status }),
        hubUrl: HUB,
        lookupOnly: true,
      });
      expect(result.ok).toBe(status === "passed");
      expect(calls).toEqual([["git", "rev-parse", "--verify", "--quiet", "HEAD^{commit}"]]);
    },
  );

  it("渡されたコミットの sha を引き、そのコミットを一時ブランチへ送る", async () => {
    const { run, calls } = fakeRun();
    const r = await runCiVerify({ run, fetch: fetchStatus({}), hubUrl: HUB, rev: "7c8e0f6" });
    expect(r.ok).toBe(false);
    expect(calls[0]).toEqual(["git", "rev-parse", "--verify", "--quiet", "7c8e0f6^{commit}"]);
    expect(pushes(calls)).toEqual([["git", "push", "origin", `${SHA}:refs/heads/verify/${SHA}`]]);
  });

  it("Hub の読み口 /v1/ci/verify を repo と sha で引く", async () => {
    const { run } = fakeRun();
    const urls: string[] = [];
    const fetch = (async (url: string) => {
      urls.push(url);
      return { status: 200, ok: true, text: JSON.stringify({ status: "passed" }) };
    }) as never;
    const r = await runCiVerify({ run, fetch, hubUrl: HUB });
    expect(r.ok).toBe(true);
    expect(urls).toEqual([
      `https://hub.example/v1/ci/verify?repo=sample-team%2Fquartetto&sha=${SHA}`,
    ]);
  });

  it("結果の記録が無ければ一時ブランチを push して始め、待たずに断る", async () => {
    const { run, calls } = fakeRun();
    const started = new Map<string, number>();
    const r = await runCiVerify({
      run,
      fetch: fetchStatus({ status: "unknown" }),
      hubUrl: HUB,
      started,
      now: () => 1_000,
    });
    expect(r.ok).toBe(false);
    expect(r.refusal).toContain("始めました");
    expect(r.refusal).toContain(`sha=${SHA}`);
    expect(pushes(calls)).toEqual([["git", "push", "origin", `${SHA}:refs/heads/verify/${SHA}`]]);
    expect(started.get(SHA)).toBe(1_000);
  });

  it("始めた後、結果が決まるまでは push し直さずに走行中として断る", async () => {
    const { run, calls } = fakeRun();
    const started = new Map([[SHA, 0]]);
    const r = await runCiVerify({
      run,
      fetch: fetchStatus({ status: "pending" }),
      hubUrl: HUB,
      started,
      now: () => 3 * 60_000,
    });
    expect(r.refusal).toContain("走らせています (3 分前に開始");
    expect(pushes(calls)).toEqual([]);
  });

  it("起動し直して開始の時刻が無くても、Hub が pending なら走行中とみなす", async () => {
    const { run, calls } = fakeRun();
    const r = await runCiVerify({
      run,
      fetch: fetchStatus({ status: "pending" }),
      hubUrl: HUB,
      started: new Map(),
    });
    expect(r.refusal).toContain("走らせています");
    expect(pushes(calls)).toEqual([]);
  });

  it("通過の記録なら通し、一時ブランチを消して開始の時刻も忘れる", async () => {
    const { run, calls } = fakeRun();
    const started = new Map([[SHA, 0]]);
    const r = await runCiVerify({
      run,
      fetch: fetchStatus({ status: "passed", stage: "", tail: "" }),
      hubUrl: HUB,
      started,
    });
    expect(r.ok).toBe(true);
    expect(pushes(calls)).toEqual([["git", "push", "origin", "--delete", `verify/${SHA}`]]);
    expect(started.has(SHA)).toBe(false);
  });

  it("決まったら、main に入った一時ブランチと時間の過ぎた一時ブランチもまとめて消す", async () => {
    const inMain = "a".repeat(40);
    const old = "b".repeat(40);
    const fresh = "c".repeat(40);
    const elsewhere = "d".repeat(40);
    const now = 10 * VERIFY_STALE_MS;
    const calls: string[][] = [];
    const run = (async (argv: string[]) => {
      calls.push(argv);
      const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
      if (argv[1] === "rev-parse") return ok(`${SHA}\n`);
      if (argv[1] === "ls-remote") {
        return ok(
          [SHA, inMain, old, fresh, elsewhere]
            .map((s) => `${s}\trefs/heads/verify/${s}`)
            .join("\n"),
        );
      }
      if (argv[1] === "rev-list") return ok(`${SHA}\n${inMain}\n`);
      if (argv[1] === "log") {
        // --ignore-missing で手元に無い elsewhere は出てこない
        return ok(
          `${old} ${(now - VERIFY_STALE_MS - 1000) / 1000}\n${fresh} ${(now - 60_000) / 1000}\n`,
        );
      }
      return ok();
    }) as never;
    const r = await runCiVerify({
      run,
      fetch: fetchStatus({ status: "passed", stage: "", tail: "" }),
      hubUrl: HUB,
      now: () => now,
    });
    expect(r.ok).toBe(true);
    expect(pushes(calls)).toEqual([
      ["git", "push", "origin", "--delete", `verify/${SHA}`, `verify/${inMain}`, `verify/${old}`],
    ]);
  });

  it("失敗の記録は段と末尾を返し、一時ブランチは消す", async () => {
    const { run, calls } = fakeRun();
    const r = await runCiVerify({
      run,
      fetch: fetchStatus({ status: "failed", stage: "lint", tail: "biome error" }),
      hubUrl: HUB,
    });
    expect(r).toEqual({ ok: false, stage: "lint", tail: "biome error" });
    expect(calls.at(-1)?.[3]).toBe("--delete");
  });

  it("開始から時間が過ぎても結果が来なければ、一時ブランチを消して push し直す", async () => {
    const { run, calls } = fakeRun();
    const started = new Map([[SHA, 0]]);
    const r = await runCiVerify({
      run,
      fetch: fetchStatus({ status: "unknown" }),
      hubUrl: HUB,
      started,
      now: () => VERIFY_STALE_MS + 1,
    });
    expect(r.refusal).toContain("走らせ直しました");
    expect(pushes(calls)).toEqual([
      ["git", "push", "origin", "--delete", `verify/${SHA}`],
      ["git", "push", "origin", `${SHA}:refs/heads/verify/${SHA}`],
    ]);
    expect(started.get(SHA)).toBe(VERIFY_STALE_MS + 1);
  });

  it("一時ブランチへの push が失敗したら始めずに断る", async () => {
    const { run } = fakeRun(false);
    const started = new Map<string, number>();
    const r = await runCiVerify({
      run,
      fetch: fetchStatus({ status: "unknown" }),
      hubUrl: HUB,
      started,
    });
    expect(r.ok).toBe(false);
    expect(r.refusal).toContain("push に失敗");
    expect(started.has(SHA)).toBe(false);
  });

  it("Hub に届かなければ push せずに断る (fail-closed)", async () => {
    const { run, calls } = fakeRun();
    const fetchDown = (async () => {
      throw new Error("ECONNREFUSED");
    }) as never;
    const r = await runCiVerify({ run, fetch: fetchDown, hubUrl: HUB });
    expect(r.ok).toBe(false);
    expect(r.refusal).toContain("Hub から読めませんでした");
    expect(pushes(calls)).toEqual([]);
  });

  it("G-11 は refusal をそのまま deny に使う", async () => {
    const d = await checkG11(
      { tool: "Bash", input: { command: "git push origin main" } },
      {
        runVerify: async () => ({
          ok: false,
          stage: "走行中",
          tail: "",
          refusal: "走らせています",
        }),
      },
    );
    expect(d).toEqual({ action: "deny", reason: "走らせています (G-11)" });
  });
});
