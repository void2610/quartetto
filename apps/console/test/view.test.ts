import type { ConsoleSnapshot } from "@quartetto/core/pure/console";
import { describe, expect, it } from "vitest";
import {
  buildViewModel,
  conductorStatusText,
  optimisticMessage,
  prUrl,
  renderConsoleHtml,
} from "../src/view.js";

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
  conversation: [],
  conductor: null,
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

describe("会話の表示 (CN-14, FIX-39)", () => {
  const withConversation = (over: Partial<ConsoleSnapshot>): ConsoleSnapshot => ({
    ...snapshot,
    ...over,
  });
  it("帯のすぐ下に会話があり、未読と受け取り済みとアプリからが付く", () => {
    const html = renderConsoleHtml(
      withConversation({
        conversation: [
          {
            kind: "message",
            id: "con_0123456789abcdef",
            text: "まだ読まれていない伝言",
            created_at: now.toISOString(),
            action: "note",
            ref: null,
            picked_at: null,
            source: "console",
          },
          {
            kind: "message",
            id: "con_fedcba9876543210",
            text: "アプリからの発言",
            created_at: now.toISOString(),
            action: "note",
            ref: null,
            picked_at: now.toISOString(),
            source: "chat",
          },
          {
            kind: "reply",
            id: "cor_0123456789abcdef",
            text: "Conductor の返事です",
            created_at: now.toISOString(),
            in_reply_to: "con_fedcba9876543210",
            turn_id: "t1",
          },
        ],
      }),
      now,
    );
    expect(html.indexOf("Conductor との会話")).toBeGreaterThan(html.indexOf("</header>") - 20);
    expect(html.indexOf("Conductor との会話")).toBeLessThan(html.indexOf("判断待ち</h2>"));
    expect(html).toContain("未読");
    expect(html).toContain("受け取り済み 12:00");
    expect(html).toContain("アプリから");
    expect(html).toContain("Conductor の返事です");
    expect(html).toContain("data-note-text");
  });
  it("20行を超える返事は先頭20行と「全文を見る」で畳む", () => {
    const long = Array.from({ length: 25 }, (_, i) => `行${i + 1}`).join("\n");
    const html = renderConsoleHtml(
      withConversation({
        conversation: [
          {
            kind: "reply",
            id: "cor_0123456789abcdef",
            text: long,
            created_at: now.toISOString(),
            in_reply_to: null,
            turn_id: null,
          },
        ],
      }),
      now,
    );
    expect(html).toContain("全文を見る");
    expect(html).toContain("行20");
    expect(html).toContain("行25");
  });
  it("送信の直後に一覧へ足され、失敗が表示される (CN-14)", () => {
    const html = renderConsoleHtml(snapshot, now, {
      items: [optimisticMessage("今送った一言", now)],
      error: null,
    });
    expect(html).toContain("今送った一言");
    const failed = renderConsoleHtml(snapshot, now, { items: [], error: "理由のテスト" });
    expect(failed).toContain("送信に失敗しました");
    expect(failed).toContain("理由のテスト");
  });
});

describe("Conductor の様子 (CN-15, FIX-39)", () => {
  const conductor = (over: Record<string, unknown>) =>
    ({
      id: "conductor",
      state: "idle",
      session_id: "s1",
      turn_started_at: null,
      turn_completed_at: null,
      heartbeat_at: now.toISOString(),
      updated_at: now.toISOString(),
      ...over,
    }) as ConsoleSnapshot["conductor"];
  it("作業中は開始時刻、待機中は最後の返事の時刻を出す", () => {
    expect(
      conductorStatusText(conductor({ state: "working", turn_started_at: now.toISOString() }), now),
    ).toBe("Conductor：作業中（12:00 から）");
    expect(conductorStatusText(conductor({ turn_completed_at: now.toISOString() }), now)).toBe(
      "Conductor：待機中（最後の返事 12:00）",
    );
    const html = renderConsoleHtml(
      {
        ...snapshot,
        conductor: conductor({ state: "working", turn_started_at: now.toISOString() }),
      },
      now,
    );
    expect(html).toContain("Conductor：作業中（12:00 から）");
  });
  it("heartbeat_at が5分より古いと「Conductor が止まっている」と目立たせる", () => {
    const stale = conductor({
      heartbeat_at: new Date(now.getTime() - 6 * 60_000).toISOString(),
    });
    expect(conductorStatusText(stale, now)).toBe("Conductor が止まっている");
    const html = renderConsoleHtml({ ...snapshot, conductor: stale }, now);
    expect(html).toContain("Conductor が止まっている");
    expect(html).toContain("conductor-stale");
    const fresh = conductor({ heartbeat_at: new Date(now.getTime() - 4 * 60_000).toISOString() });
    expect(conductorStatusText(fresh, now)).not.toBe("Conductor が止まっている");
  });
});
