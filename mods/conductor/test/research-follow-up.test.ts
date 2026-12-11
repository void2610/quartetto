import type { LeaseWithContext } from "@quartetto/core/pure/executor";
import { describe, expect, it } from "vitest";
import type { HubFetch } from "../src/caps.js";
import { RESEARCH_FOLLOW_UP_STEP } from "../src/lifecycle-steps.js";
import { isResearchLease, researchFollowUpRefusal } from "../src/research-follow-up.js";

const HUB = "https://hub.example";
const TASK = "tsk_0123456789abcdef";
const IMPL = "tsk_fedcba9876543210";
const DOC = "https://claude.ai/artifact/report-1";

const json = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: {},
  text: JSON.stringify(body),
});

function fetchWith(tasks: Record<string, unknown>): HubFetch {
  return (async (url: string) => {
    const id = url.split("/v1/tasks/")[1] ?? "";
    return id in tasks ? json(200, tasks[id]) : json(404, { error: "not_found" });
  }) as HubFetch;
}

const research = (data: Record<string, unknown> = {}) => ({
  id: TASK,
  notes: "",
  data,
  artifacts: [{ kind: "doc", ref: DOC }],
});

const leaseOf = (ref: Record<string, unknown>) =>
  ({
    lease: { id: "lse_0123456789abcdef", task_id: TASK, external_ref: ref },
    executor: { kind: "muse" },
  }) as unknown as LeaseWithContext;

describe("調べ物のレポートを閉じて終わりにさせない (research-follow-up)", () => {
  it("取り入れ先も不採用の理由も無ければ断る", async () => {
    const reason = await researchFollowUpRefusal(fetchWith({ [TASK]: research() }), HUB, TASK);
    expect(reason).toContain("research_follow_up");
    expect(reason).toContain(DOC);
  });

  it("実装のタスクの notes にレポートのリンクがあれば通し、無ければ断る", async () => {
    const withImpl = research({ research_follow_up: { impl_task_id: IMPL } });
    const linked = { id: IMPL, notes: `調べ物のレポート: ${DOC}` };
    expect(
      await researchFollowUpRefusal(fetchWith({ [TASK]: withImpl, [IMPL]: linked }), HUB, TASK),
    ).toBeNull();
    const unlinked = { id: IMPL, notes: "実装する" };
    expect(
      await researchFollowUpRefusal(fetchWith({ [TASK]: withImpl, [IMPL]: unlinked }), HUB, TASK),
    ).toContain(IMPL);
    expect(await researchFollowUpRefusal(fetchWith({ [TASK]: withImpl }), HUB, TASK)).toContain(
      "見つかりません",
    );
  });

  it("取り入れない理由があれば通す。レポートの無いタスクは見ない", async () => {
    const noAdopt = research({ research_follow_up: { no_adopt_reason: "今の設計と合わない" } });
    expect(await researchFollowUpRefusal(fetchWith({ [TASK]: noAdopt }), HUB, TASK)).toBeNull();
    const noDoc = {
      id: TASK,
      data: {},
      artifacts: [{ kind: "file", ref: "/tmp/a.csv" }],
    };
    expect(await researchFollowUpRefusal(fetchWith({ [TASK]: noDoc }), HUB, TASK)).toBeNull();
  });

  it("段は research で始めた lease だけに当たる", () => {
    expect(isResearchLease(leaseOf({ work_kind: "research" }))).toBe(true);
    expect(
      RESEARCH_FOLLOW_UP_STEP.appliesTo(leaseOf({ work_kind: "research" }), "closeCheck"),
    ).toBe(true);
    expect(RESEARCH_FOLLOW_UP_STEP.appliesTo(leaseOf({ work_kind: "code" }), "closeCheck")).toBe(
      false,
    );
    expect(RESEARCH_FOLLOW_UP_STEP.appliesTo(leaseOf({}), "closeCheck")).toBe(false);
  });
});
