import type { LeaseWithContext } from "@quartetto/core/pure/executor";
import { describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import { LIFECYCLE_STEPS } from "../src/lifecycle-steps.js";
import {
  type LifecycleStep,
  runBrief,
  runCleanup,
  runCloseChecks,
  runPrepare,
} from "../src/lifecycle.js";
import { EXECUTOR_CONFIG, PROJECT_CONFIG } from "./fixtures.js";

const caps = {} as Caps;

function lease(kind: string): LeaseWithContext {
  return {
    lease: { id: "lse_0123456789abcdef", external_ref: {} },
    executor: {
      id: "ex1",
      kind,
      capabilities: kind.startsWith("claude") ? ["out:artifact"] : [],
      config: { ...(EXECUTOR_CONFIG as Record<string, Record<string, unknown>>)[kind] },
    },
    project: { id: "demo", repo: null, config: { ...PROJECT_CONFIG } },
    agent: { id: kind, kind: kind === "claude-local" ? "claude" : kind, config: {} },
    host: {
      id: "mac-a",
      access_policy: null,
      start: "relay",
      config: { ssh_host: "mac-a", platform: "darwin", repo_root: "~/Documents/GitHub" },
    },
  } as unknown as LeaseWithContext;
}

/** 呼ばれた順を log に残す段を作る */
function step(
  name: string,
  log: string[],
  opts: {
    kind?: string;
    prepare?: string | null | Error;
    check?: string | null | Error;
    cleanup?: string | null | Error;
  } = {},
): LifecycleStep {
  const answer = async (phase: string, v: string | null | Error | undefined) => {
    log.push(`${phase}:${name}`);
    if (v instanceof Error) throw v;
    return v ?? null;
  };
  return {
    name,
    appliesTo: (l) => !opts.kind || l.executor.kind === opts.kind,
    ...("prepare" in opts ? { prepare: () => answer("prepare", opts.prepare) } : {}),
    ...("check" in opts ? { closeCheck: () => answer("check", opts.check) } : {}),
    ...("cleanup" in opts ? { cleanup: () => answer("cleanup", opts.cleanup) } : {}),
  };
}

describe("準備 (runPrepare)", () => {
  it("登録順に準備し、対象外の段は飛ばす", async () => {
    const log: string[] = [];
    const steps = [
      step("a", log, { prepare: null }),
      step("muse-only", log, { kind: "muse", prepare: null }),
      step("b", log, { prepare: null }),
    ];
    expect((await runPrepare(steps, caps, lease("claude-local"))).refusal).toBeNull();
    expect(log).toEqual(["prepare:a", "prepare:b"]);
  });

  it("断った段で止め、それまでに準備した段だけを逆順に片付ける", async () => {
    const log: string[] = [];
    const steps = [
      step("a", log, { prepare: null, cleanup: null }),
      step("b", log, { prepare: null, cleanup: null }),
      { ...step("full", log, { prepare: "枠がいっぱい", cleanup: null }), refuseCode: "slots" },
      step("after", log, { prepare: null, cleanup: null }),
      step("cleanup-only", log, { cleanup: null }),
    ];
    expect((await runPrepare(steps, caps, lease("claude-local"))).refusal).toEqual({
      step: "full",
      code: "slots",
      reason: "枠がいっぱい",
    });
    expect(log).toEqual(["prepare:a", "prepare:b", "prepare:full", "cleanup:b", "cleanup:a"]);
  });

  it("準備が投げたら、断ったものとして扱う", async () => {
    const log: string[] = [];
    const out = await runPrepare(
      [step("a", log, { prepare: new Error("ssh が切れた") })],
      caps,
      lease("claude-local"),
    );
    expect(out.refusal?.code).toBe("prepare_refused");
    expect(out.refusal?.reason).toContain("ssh が切れた");
  });
});

describe("指示書に足す文 (runBrief)", () => {
  it("当てはまる段の文を登録順に集め、投げた段は断らずに理由を note に残す", async () => {
    const steps: LifecycleStep[] = [
      { name: "a", appliesTo: () => true, brief: async () => ({ brief: "A の文", note: "A" }) },
      {
        name: "muse-only",
        appliesTo: (l) => l.executor.kind === "muse",
        brief: async () => ({ brief: "M" }),
      },
      {
        name: "broken",
        appliesTo: () => true,
        brief: async () => {
          throw new Error("読めない");
        },
      },
      { name: "none", appliesTo: () => true, brief: async () => null },
      { name: "b", appliesTo: () => true, brief: async () => ({ brief: "B の文" }) },
    ];
    expect(await runBrief(steps, caps, lease("claude-local"))).toEqual({
      brief: ["A の文", "B の文"],
      notes: [
        { step: "a", note: "A" },
        { step: "broken", note: "broken の指示書の文を作れませんでした: 読めない" },
      ],
    });
  });
});

describe("閉じる前の確かめ (runCloseChecks)", () => {
  it("最初に断った段の理由を返し、後ろの段は確かめない", async () => {
    const log: string[] = [];
    const steps = [
      step("a", log, { check: null }),
      { ...step("unpushed", log, { check: "未 push" }), refuseCode: "needs_input" },
      step("c", log, { check: null }),
    ];
    expect(await runCloseChecks(steps, caps, lease("claude-local"))).toEqual({
      step: "unpushed",
      code: "needs_input",
      reason: "未 push",
    });
    expect(log).toEqual(["check:a", "check:unpushed"]);
  });

  it("確かめられなかったときも閉じない", async () => {
    const out = await runCloseChecks(
      [step("a", [], { check: new Error("読めない") })],
      caps,
      lease("claude-local"),
    );
    expect(out?.code).toBe("close_refused");
    expect(out?.reason).toContain("読めない");
  });
});

describe("後片付け (runCleanup)", () => {
  it("逆順に片付け、1つが失敗しても残りを続けて結果を全部返す", async () => {
    const log: string[] = [];
    const steps = [
      step("a", log, { cleanup: "a を片付けた" }),
      step("b", log, { cleanup: new Error("b は失敗") }),
      step("c", log, { cleanup: null }),
      step("muse-only", log, { kind: "muse", cleanup: null }),
    ];
    expect(await runCleanup(steps, caps, lease("claude-local"), "closed")).toEqual([
      { step: "c", ok: true, note: null },
      { step: "b", ok: false, note: "b は失敗" },
      { step: "a", ok: true, note: "a を片付けた" },
    ]);
    expect(log).toEqual(["cleanup:c", "cleanup:b", "cleanup:a"]);
  });
});

describe("組み込みの段", () => {
  it("Mac のフォルダで動く Worker と Muse に、それぞれの段が当たる", () => {
    const names = (kind: string) =>
      LIFECYCLE_STEPS.filter((s) => s.appliesTo(lease(kind))).map((s) => s.name);
    expect(names("claude-local")).toEqual([
      "workload-budget",
      "served-folder",
      "leftover-work",
      "worker-plugin",
      "symptom-acceptance",
      "unpushed-work",
      "claude-session",
      "companion-processes",
      "progress-artifact",
      "recording",
    ]);
    expect(names("claude-api")).toEqual([
      "workload-budget",
      "served-folder",
      "leftover-work",
      "worker-plugin",
      "symptom-acceptance",
      "unpushed-work",
      "companion-processes",
      "recording",
    ]);
    expect(names("muse")).toEqual(["symptom-acceptance", "muse-thread", "muse-unity", "recording"]);
    // Codex も台のフォルダで動くので同じ段が当たる。プラグインと Artifact の段は当たらない
    expect(names("codex")).toEqual([
      "workload-budget",
      "served-folder",
      "leftover-work",
      "symptom-acceptance",
      "unpushed-work",
      "companion-processes",
      "recording",
    ]);
    expect(names("claude-cloud")).toEqual([
      "symptom-acceptance",
      "claude-session",
      "progress-artifact",
      "recording",
    ]);
  });
});

it("同じ Claude エージェントでもコンテナでは台の作業フォルダに触れない", () => {
  const ctx = lease("claude-local");
  ctx.agent = { id: "agent-a", kind: "claude" };
  ctx.host = { id: "host-a", start: "container", access_policy: null };
  const names = () => LIFECYCLE_STEPS.filter((s) => s.appliesTo(ctx)).map((s) => s.name);
  expect(names()).toContain("claude-session");
  expect(names()).not.toContain("served-folder");
  ctx.host.start = "relay";
  ctx.host.config = { platform: "darwin" };
  expect(names()).toContain("served-folder");
  expect(names()).toContain("workload-budget");
  ctx.host.config.platform = "linux";
  expect(names()).not.toContain("workload-budget");
});
