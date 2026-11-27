import { describe, expect, it } from "vitest";
import { createGrant } from "../src/modes.js";
import { abovePromptText, buildPaneModel, statusLineText } from "../src/ui.js";

const now = new Date("2026-11-27T00:00:00.000Z");

describe("画面 (7.8)", () => {
  const summary = {
    tasks_by_status: { open: 3, in_progress: 2, done: 5, cancelled: 1 },
    active_leases: [
      {
        id: "lse_1",
        executor_id: "cloud",
        project_id: "demo",
        task_id: null,
        acquired_at: "2026-11-27T00:00:00.000Z",
        external_ref: {},
      },
    ],
    pools: [],
    prs_needing_attention: [
      {
        ref: "sample-team/demo#7",
        state: "ci_failing",
        task_id: null,
        lease_id: null,
        updated_at: "2026-11-27T00:00:00.000Z",
      },
    ],
    agenda: {
      open_questions: 2,
      due: [
        {
          id: "agd_1",
          kind: "question_to_human",
          content: "質問1",
          due_at: "2026-11-27T00:00:00.000Z",
        },
      ],
    },
  };

  it("ペインは UI-01 の順と内容で組み立てる", () => {
    const model = buildPaneModel(summary, "think", [createGrant("Bash", now)], now);
    expect(model.questions).toEqual(["質問1"]);
    expect(model.prs).toEqual([{ ref: "sample-team/demo#7", state: "ci_failing" }]);
    expect(model.leases).toHaveLength(1);
    expect(model.open_tasks).toEqual({ open: 3, in_progress: 2 });
    expect(model.mode).toBe("think");
    expect(model.active_grants).toBe(1);
  });

  it("帯はモードと許可数 (UI-02)", () => {
    expect(abovePromptText("build", [createGrant("Bash", now)], now)).toBe(
      "quartetto: build · 許可 1",
    );
  });

  it("ステータスライン (UI-03)", () => {
    expect(statusLineText(summary)).toBe("qt: 稼働 1 · 要対応 3");
  });
});
