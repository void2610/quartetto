import type { LeaseWithContext } from "@quartetto/core/pure/executor";
import { describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import { LIFECYCLE_STEPS, WORKER_CHECKS_STEP } from "../src/lifecycle-steps.js";
import { runBrief } from "../src/lifecycle.js";
import { workerChecksBrief, workerChecksOf } from "../src/worker-checks.js";
import { PROJECT_CONFIG } from "./fixtures.js";

const caps = {} as Caps;

function lease(project: Record<string, unknown>): LeaseWithContext {
  return {
    lease: { id: "lse_0123456789abcdef", task_id: "tsk_0123456789abcdef", external_ref: {} },
    executor: { id: "ex1", kind: "muse", capabilities: [], config: {} },
    project,
  } as unknown as LeaseWithContext;
}

describe("worker-checks の段", () => {
  it("プロジェクトの行の data.worker_checks があると、指示書の末尾に確かめの節が載る", async () => {
    const ctx = lease({
      id: "demo",
      repo: null,
      config: { ...PROJECT_CONFIG },
      data: { worker_checks: ["確かめ甲を行う", "確かめ乙を行う"] },
    });
    const out = await runBrief(LIFECYCLE_STEPS, caps, ctx);
    expect(out.brief.at(-1)).toBe("# コミットの前に行う確かめ\n- 確かめ甲を行う\n- 確かめ乙を行う");
  });

  it("config.worker_checks (qt_project_put で書ける場所) からも読む", async () => {
    const ctx = lease({
      id: "demo",
      repo: null,
      config: { ...PROJECT_CONFIG, worker_checks: ["確かめ甲を行う"] },
    });
    expect(workerChecksOf(ctx.project)).toEqual(["確かめ甲を行う"]);
    const out = await runBrief([WORKER_CHECKS_STEP], caps, ctx);
    expect(out.brief).toEqual(["# コミットの前に行う確かめ\n- 確かめ甲を行う"]);
  });

  it("行に無ければ何も足されない", async () => {
    const ctx = lease({ id: "demo", repo: null, config: { ...PROJECT_CONFIG } });
    expect(workerChecksOf(ctx.project)).toEqual([]);
    expect(workerChecksBrief(ctx.project)).toBeNull();
    const out = await runBrief([WORKER_CHECKS_STEP], caps, ctx);
    expect(out.brief).toEqual([]);
    expect(WORKER_CHECKS_STEP.appliesTo(ctx)).toBe(false);
  });

  it("文でないもの・空の文は除く", () => {
    const ctx = lease({
      id: "demo",
      repo: null,
      config: { ...PROJECT_CONFIG, worker_checks: ["", "  ", 42, "確かめ甲を行う"] },
    });
    expect(workerChecksOf(ctx.project)).toEqual(["確かめ甲を行う"]);
  });
});
