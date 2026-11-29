import type { ConsoleSnapshot } from "@quartetto/core/pure/console";
import { describe, expect, it } from "vitest";
import { buildViewModel, prUrl, renderConsoleHtml } from "../src/view.js";

const now = new Date("2026-11-29T03:00:00.000Z");

const snapshot: ConsoleSnapshot = {
  summary: {
    tasks_by_status: { waiting: 1, in_progress: 1 },
    active_leases: [],
    pools: [],
    prs_needing_attention: [],
    agenda: { open_questions: 1, due: [] },
  },
  agenda: [
    {
      id: "agd_0123456789abcdef",
      kind: "question_to_human",
      content: "進めてよいですか",
      ref: null,
      due_at: null,
      status: "open",
      options: ["はい", "いいえ"],
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
      resolved_at: null,
    },
  ],
  tasks: [
    {
      id: "tsk_0123456789abcdef",
      project_id: "demo",
      parent_id: null,
      title: "止まっている作業",
      status: "in_progress",
      notes: "",
      data: {},
      created_at: now.toISOString(),
      updated_at: new Date(now.getTime() - 45 * 60_000).toISOString(),
    },
    {
      id: "tsk_fedcba9876543210",
      project_id: "demo",
      parent_id: null,
      title: "判断待ちの作業",
      status: "waiting",
      notes: "",
      data: { waiting_on: "human" },
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    },
  ],
  leases: [
    {
      id: "lse_0123456789abcdef",
      executor_id: "mac01",
      project_id: "demo",
      task_id: "tsk_0123456789abcdef",
      status: "active",
      external_ref: {},
      acquired_at: now.toISOString(),
      updated_at: now.toISOString(),
      latest_worker_status: "running",
    },
  ],
  prs: [
    {
      id: "art_0123456789abcdef",
      ref: "sample-team/demo#12",
      state: "approved",
      task_id: null,
      lease_id: null,
      task_title: null,
      project_id: "demo",
      project_repo: "sample-team/demo",
      updated_at: now.toISOString(),
    },
  ],
  events: [
    {
      seq: 1,
      task_id: null,
      lease_id: null,
      type: "worker.status",
      payload: { state: "running" },
      created_at: now.toISOString(),
    },
  ],
};

describe("画面の描画 (CN-04, CN-11)", () => {
  it("判断待ちと止まっている作業が表示される", () => {
    const html = renderConsoleHtml(snapshot, now);
    expect(html).toContain("判断待ち 3");
    expect(html).toContain("止まっている 1");
    expect(html).toContain("進めてよいですか");
    expect(html).toContain('data-action="answer"');
    expect(html).toContain("はい");
    expect(html).toContain("マージ可");
    expect(html).toContain("https://github.com/sample-team/demo/pull/12");
    expect(html).toContain("止まっている作業");
    expect(html).toContain('<span class="stalled">止まっている</span>');
    expect(html).toContain("実行先: mac01");
    expect(html).toContain("Worker: running");
    expect(html).toContain("判断待ちの作業");
  });
  it("view model の数が帯と一致する", () => {
    const vm = buildViewModel(snapshot, now);
    expect(vm.counts).toEqual({ waiting: 3, running: 2, stalled: 1 });
    expect(vm.questions).toHaveLength(1);
    expect(vm.approvedPrs).toHaveLength(1);
    expect(vm.waitingTasks).toHaveLength(1);
  });
  it("PR の URL は ref から作る", () => {
    expect(prUrl("sample-team/demo#12")).toBe("https://github.com/sample-team/demo/pull/12");
    expect(prUrl("変なref")).toBeNull();
  });
});
