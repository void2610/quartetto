import { beforeEach, describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import { parseSmokeFailures, runDeploySmoke, smokeAfterDeploy } from "../src/deploy-smoke.js";
import { state } from "../src/state.js";
import {
  ATTENTION_GATHER_MS,
  emptyWakeQueue,
  flushWake,
  resetFlushTimer,
} from "../src/wake-queue.js";

beforeEach(() => {
  state.wakeQueue = emptyWakeQueue();
  state.wakeQueue.fullBriefNext = false;
  state.conductorWorking = false;
  state.conductorUsageLimitUntil = null;
  resetFlushTimer();
});

function fakeCaps(smoke: { exitCode: number; stdout: string; stderr?: string }) {
  const prompted: string[] = [];
  const logs: string[] = [];
  const calls: string[][] = [];
  const caps = {
    fetch: async () => ({ ok: true, status: 200, text: "{}" }),
    processRun: async (argv: string[]) => {
      calls.push(argv);
      if (argv.includes("smoke:console")) {
        return { exitCode: smoke.exitCode, stdout: smoke.stdout, stderr: smoke.stderr ?? "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    promptSubmit: async (text: string) => {
      prompted.push(text);
    },
    uiLog: (text: string) => {
      logs.push(text);
    },
  } as unknown as Caps;
  return { caps, prompted, logs, calls };
}

const FAIL_OUTPUT = [
  "SMOKE OK snapshot: http://localhost:8801/api/snapshot -> 200",
  'SMOKE FAIL snapshot: http://localhost:8801/api/snapshot -> 400 {"error":"D1_ERROR: too many SQL variables at offset 406"}',
  "SMOKE RESULT: FAIL (1 件)",
].join("\n");

describe("デプロイ後のスモーク (mod)", () => {
  it("SMOKE FAIL の行から URL・状態・応答の先頭200字を拾う", () => {
    const failures = parseSmokeFailures(FAIL_OUTPUT);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.url).toBe("http://localhost:8801/api/snapshot");
    expect(failures[0]?.status).toBe("400");
    expect(failures[0]?.head).toContain("too many SQL variables");
    const long = parseSmokeFailures(
      `SMOKE FAIL task detail (タスク詳細): https://console.example/api/tasks/tsk_1 -> 500 ${"y".repeat(300)}`,
    );
    expect(long[0]?.head).toHaveLength(200);
  });

  it("スモークが通れば Conductor を起こさない", async () => {
    const { caps, prompted, calls } = fakeCaps({
      exitCode: 0,
      stdout: "SMOKE OK snapshot: http://localhost:8801/api/snapshot -> 200\nSMOKE RESULT: OK",
    });
    expect(await smokeAfterDeploy(caps, "", "/repo")).toBe(true);
    expect(calls.some((argv) => argv.join(" ") === "pnpm smoke:console")).toBe(true);
    expect(prompted).toEqual([]);
  });

  it("スモークが落ちたら失敗した URL と応答の先頭を要対応として控えに入れ、送り出しで起こす", async () => {
    const { caps, prompted } = fakeCaps({ exitCode: 1, stdout: FAIL_OUTPUT });
    expect(await smokeAfterDeploy(caps, "", "/repo")).toBe(false);
    expect(prompted).toEqual([]);
    const ev = state.wakeQueue.items[0];
    expect(ev?.category).toBe("attention");
    await flushWake(caps, "", { now: (ev?.firstAt ?? 0) + ATTENTION_GATHER_MS });
    expect(prompted).toHaveLength(1);
    expect(prompted[0]).toContain("■ 要対応\n- デプロイ後のスモークが落ちました");
    expect(prompted[0]).toContain("http://localhost:8801/api/snapshot");
    expect(prompted[0]).toContain("too many SQL variables");
  });

  it("FAIL の行が無い失敗でも出力の末尾を載せて起こす", async () => {
    const { caps, prompted } = fakeCaps({
      exitCode: 1,
      stdout: "",
      stderr: "wrangler dev が起動しませんでした",
    });
    const result = await runDeploySmoke(caps, "/repo");
    expect(result.ok).toBe(false);
    expect(result.failures[0]?.head).toContain("wrangler");
    expect(await smokeAfterDeploy(caps, "", "/repo")).toBe(false);
    expect(state.wakeQueue.items[0]?.text).toContain("wrangler dev が起動しませんでした");
  });
});
