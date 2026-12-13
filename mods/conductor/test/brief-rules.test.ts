import { buildBrief } from "@quartetto/core/pure/brief";
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { describe, expect, it } from "vitest";
import { briefRulesBrief, briefRulesOf } from "../src/brief-rules.js";
import type { Caps } from "../src/caps.js";
import { BRIEF_RULES_STEP, LIFECYCLE_STEPS } from "../src/lifecycle-steps.js";
import { runBrief } from "../src/lifecycle.js";
import { PROJECT_CONFIG } from "./fixtures.js";

const caps = {} as Caps;

function lease(project: Record<string, unknown>): LeaseWithContext {
  return {
    lease: { id: "lse_0123456789abcdef", task_id: "tsk_0123456789abcdef", external_ref: {} },
    worker: { id: "ex1", kind: "muse", capabilities: [], config: {} },
    project,
  } as unknown as LeaseWithContext;
}

describe("brief-rules の段", () => {
  it("config.brief_rules があると、指示書の末尾に決まりの節が1回だけ載る", async () => {
    const ctx = lease({
      id: "demo",
      repo: null,
      config: { ...PROJECT_CONFIG, brief_rules: ["確かめ甲を行う", "確かめ乙を行う"] },
    });
    const out = await runBrief(LIFECYCLE_STEPS, caps, ctx);
    const section = "# プロジェクトの決まり\n- 確かめ甲を行う\n- 確かめ乙を行う";
    expect(out.brief.at(-1)).toBe(section);
    expect(out.brief.filter((b) => b.includes("確かめ甲を行う"))).toHaveLength(1);
  });

  it("行に無ければ何も足されない", async () => {
    const ctx = lease({ id: "demo", repo: null, config: { ...PROJECT_CONFIG } });
    expect(briefRulesOf(ctx.project)).toEqual([]);
    expect(briefRulesBrief(ctx.project)).toBeNull();
    const out = await runBrief([BRIEF_RULES_STEP], caps, ctx);
    expect(out.brief).toEqual([]);
    expect(BRIEF_RULES_STEP.appliesTo(ctx)).toBe(false);
  });

  it("worker_checks の鍵は読まない (config でも行の data でも)", async () => {
    const ctx = lease({
      id: "demo",
      repo: null,
      config: { ...PROJECT_CONFIG, worker_checks: ["確かめ甲を行う"] },
      data: { worker_checks: ["確かめ乙を行う"] },
    });
    expect(briefRulesOf(ctx.project)).toEqual([]);
    const out = await runBrief([BRIEF_RULES_STEP], caps, ctx);
    expect(out.brief).toEqual([]);
  });

  it("quartetto の決まりの文は、受け入れ条件に無くても指示書に載り、ほかのプロジェクトには載らない", async () => {
    // quartetto の行の config.brief_rules にある文 (0051 の移行で替えたもの)
    const rule =
      "pnpm verify は流さない（報告のコミットの CI は Conductor の側で流す）。代わりに、報告と push の前に pnpm test:verify（mods を含む全 workspace）を流す";
    const assemble = async (ctx: LeaseWithContext) => {
      const briefed = await runBrief(LIFECYCLE_STEPS, caps, ctx);
      return buildBrief({
        lease_id: "lse_0123456789abcdef",
        task_id: "tsk_0123456789abcdef",
        branch: "work/tsk_0123456789abcdef",
        pr: "none",
        goal: "やる",
        acceptance: ["成果を確かめる"],
        extra: briefed.brief.join("\n\n"),
      });
    };
    const quartetto = await assemble(
      lease({
        id: "quartetto",
        repo: "sample-team/quartetto",
        config: { ...PROJECT_CONFIG, brief_rules: [rule, "確かめ甲を行う"] },
      }),
    );
    expect(quartetto).toContain(`# プロジェクトの決まり\n- ${rule}`);
    expect(quartetto).not.toContain("変えた所に関わるテストだけ");

    const other = await assemble(
      lease({
        id: "demo",
        repo: "sample-team/demo",
        config: { ...PROJECT_CONFIG, brief_rules: ["確かめ甲を行う"] },
      }),
    );
    expect(other).toContain("# プロジェクトの決まり\n- 確かめ甲を行う");
    expect(other).not.toContain("pnpm test:verify");
  });

  it("文でないもの・空の文は除く", () => {
    const ctx = lease({
      id: "demo",
      repo: null,
      config: { ...PROJECT_CONFIG, brief_rules: ["", "  ", 42, "確かめ甲を行う"] },
    });
    expect(briefRulesOf(ctx.project)).toEqual(["確かめ甲を行う"]);
  });
});
