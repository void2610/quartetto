import { describe, expect, it } from "vitest";
import { createAuthorization } from "../src/authorizations.js";
import { abovePromptText, buildPaneModel, statusLineText } from "../src/ui.js";

const now = new Date("2026-11-27T00:00:00.000Z");
const auth = createAuthorization("write", "このリポジトリを直してください", "utt_1", now);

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
    const model = buildPaneModel(summary, [auth], now);
    expect(model.questions).toEqual(["質問1"]);
    expect(model.prs).toEqual([{ ref: "sample-team/demo#7", state: "ci_failing" }]);
    expect(model.leases).toHaveLength(1);
    expect(model.open_tasks).toEqual({ open: 3, in_progress: 2 });
    expect(model.active_authorizations).toBe(1);
  });

  it("帯は有効な許可の scope と引用の先頭 (UI-02, FIX-23)", () => {
    expect(abovePromptText([auth], now)).toBe("quartetto: write「このリポジトリを直してください」");
    expect(abovePromptText([], now)).toBe("quartetto: 許可なし");
  });

  it("ステータスライン (UI-03)", () => {
    expect(statusLineText(summary)).toBe("qt: 稼働 1 · 要対応 3");
  });
});
