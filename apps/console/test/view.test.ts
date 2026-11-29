import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
      latest_worker_status_at: new Date(now.getTime() - 45 * 60_000).toISOString(),
    },
  ],
  projects: [
    {
      id: "demo",
      name: "Demo",
      repo: "sample-team/demo",
      config: {},
      status: "active",
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    },
  ],
  executors: [
    {
      id: "mac01",
      kind: "claude-local",
      name: "Mac1",
      pool_id: null,
      capabilities: [],
      max_concurrency: 2,
      config: { ssh_host: "mac01" },
      enabled: true,
      active: 1,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
      ssh_host: "mac01",
      agent_connected: true,
    },
  ],
  pools: [
    {
      id: "pool1",
      capacity: 4,
      paused_until: null,
      description: "",
      active: 1,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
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
    expect(html).toContain("判断待ちの作業");
    const projectHtml = renderConsoleHtml(snapshot, now, undefined, { route: "#/projects/demo" });
    expect(projectHtml).toContain("止まっている作業");
    expect(projectHtml).toContain('<span class="stalled">止まっている</span>');
    expect(projectHtml).toContain("実行先: mac01");
    expect(projectHtml).toContain("Worker: running");
  });
  it("view model の数が帯と一致する", () => {
    const vm = buildViewModel(snapshot, now);
    // CN-19: 稼働中は active な lease の数 (1)、止まっているは lease つきで30分以上変化なし (1)
    expect(vm.counts).toEqual({ waiting: 3, running: 1, stalled: 1 });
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
    // CN-23 (1): 本体では会話の上に判断待ちを固定して出す
    expect(html.indexOf("Conductor との会話")).toBeGreaterThan(html.indexOf("判断待ち</h2>"));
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

describe("FIX-42: サイドバーと詳細 (CN-19〜CN-23)", () => {
  it("帯が body の最初の要素で、ハンバーガーボタンが帯の中にある (CN-20, CN-23)", async () => {
    const html = renderConsoleHtml(snapshot, now);
    // 描画の先頭が帯で、帯の中 (</header> より前) にハンバーガーがある
    expect(html.startsWith('<header class="band">')).toBe(true);
    const bandEnd = html.indexOf("</header>");
    const burger = html.indexOf("data-hamburger");
    expect(burger).toBeGreaterThan(0);
    expect(burger).toBeLessThan(bandEnd);
    expect(html.split("data-hamburger")).toHaveLength(2);
    // ページ側: h1 が無く、body の最初の要素は帯を描く #app である
    const page = await readFile(
      join(dirname(fileURLToPath(import.meta.url)), "../public/index.html"),
      "utf8",
    );
    expect(page).not.toContain("<h1");
    expect(/<body>\s*<main id="app">/.test(page)).toBe(true);
    // 768px 以上ではボタンを出さず、未満では帯の中で出す
    expect(page).toContain(".hamburger { display: none;");
    const mobileCss = page.slice(page.indexOf("@media (max-width: 767px)"));
    expect(mobileCss).toContain(".hamburger { display: inline-block; }");
  });
  it("サイドバーが Conductor・プロジェクト・リソースの3つで、バッジとハンバーガーが付く", () => {
    const html = renderConsoleHtml(snapshot, now);
    expect(html).toContain("data-hamburger");
    expect(html).toContain('data-nav="conductor"');
    expect(html).toContain('href="#/conductor"');
    expect(html).toContain('href="#/projects/demo"');
    expect(html).toContain("プロジェクト無し");
    expect(html).toContain('href="#/projects/none"');
    expect(html).toContain('data-nav="resources"');
    expect(html).toContain('href="#/resources"');
    expect(html).toContain("判断待ち 3");
    expect(html).toContain("タスク 2");
    expect(html).toContain("止まっている 1");
    // サイドバーの最上部に Conductor の様子 (CN-15 / CN-23)。様子が無い fixture では nav が先に出るため、様子つきで確認する
    const withConductor = renderConsoleHtml(
      {
        ...snapshot,
        conductor: {
          id: "conductor",
          state: "idle",
          session_id: "s1",
          turn_started_at: null,
          turn_completed_at: now.toISOString(),
          heartbeat_at: now.toISOString(),
          updated_at: now.toISOString(),
        },
      },
      now,
    );
    expect(withConductor.indexOf("Conductor：待機中")).toBeLessThan(
      withConductor.indexOf('data-nav="conductor"'),
    );
  });
  it("# で開くものが決まり、本体は選んだもの1つだけを見せる", () => {
    const projectHtml = renderConsoleHtml(snapshot, now, undefined, { route: "#/projects/demo" });
    expect(projectHtml).toContain("止まっている作業");
    expect(projectHtml).not.toContain("Conductor との会話");
    const noneHtml = renderConsoleHtml(snapshot, now, undefined, { route: "#/projects/none" });
    expect(noneHtml).toContain("プロジェクト無し");
    expect(noneHtml).toContain("タスクはありません");
    const resourcesHtml = renderConsoleHtml(snapshot, now, undefined, { route: "#/resources" });
    expect(resourcesHtml).toContain("Mac1");
    expect(resourcesHtml).not.toContain("Conductor との会話");
  });
  it("状態の値が日本語の名前で出る (CN-20)", () => {
    const html = renderConsoleHtml(snapshot, now, undefined, { route: "#/projects/demo" });
    expect(html).toContain("(進行中)");
    expect(html).toContain("(待ち)");
    expect(html).not.toContain("(in_progress)");
    expect(html).not.toContain("(waiting)");
  });
  it("lease の無いタスクに進めて・止めて・やり直してが出ず、lease のあるタスクには出る (CN-21)", () => {
    const html = renderConsoleHtml(snapshot, now, undefined, { route: "#/projects/demo" });
    const waitingCard = html.slice(html.indexOf("判断待ちの作業"));
    expect(waitingCard).not.toContain("進めて");
    const leasedCard = html.slice(html.indexOf("止まっている作業"), html.indexOf("判断待ちの作業"));
    expect(leasedCard).toContain("進めて");
    expect(leasedCard).toContain("止めて");
    expect(leasedCard).toContain("やり直して");
  });
  it("判断待ちのタスクに notes の全文と「済んだ」「返事を書く」が出る (CN-21)", () => {
    const withNotes: ConsoleSnapshot = {
      ...snapshot,
      tasks: snapshot.tasks.map((t) =>
        t.id === "tsk_fedcba9876543210" ? { ...t, notes: "判断材料の1行目\n判断材料の2行目" } : t,
      ),
    };
    const html = renderConsoleHtml(withNotes, now);
    expect(html).toContain("判断材料の1行目\n判断材料の2行目");
    expect(html).toContain('data-action="go"');
    expect(html).toContain('data-text="済んだ"');
    expect(html).toContain(">済んだ</button>");
    expect(html).toContain('data-task-note-input="tsk_fedcba9876543210"');
    expect(html).toContain('data-action="task-note"');
    expect(html).toContain("返事を書く");
  });
  it("タスクの詳細が task(id) の中身を出す (CN-23)", () => {
    const html = renderConsoleHtml(snapshot, now, undefined, {
      route: "#/tasks/tsk_0123456789abcdef",
      taskDetail: {
        task: snapshot.tasks[0] as ConsoleSnapshot["tasks"][number],
        leases: snapshot.leases,
        artifacts: [
          {
            id: "art_0123456789abcdef",
            task_id: "tsk_0123456789abcdef",
            lease_id: null,
            kind: "pr",
            ref: "sample-team/demo#12",
            state: "approved",
            data: {},
            created_at: now.toISOString(),
            updated_at: now.toISOString(),
          },
        ],
        events: snapshot.events,
      },
    });
    expect(html).toContain("lease と実行先");
    expect(html).toContain("lse_0123456789abcdef");
    expect(html).toContain("sample-team/demo#12");
    expect(html).toContain("直近のイベント");
  });
  it("リソースに実行先ごとのつながり・lease・上限が出て、切れている Mac が「切断」と出る (CN-23)", () => {
    const disconnected: ConsoleSnapshot = {
      ...snapshot,
      executors: snapshot.executors.map((e) => ({ ...e, agent_connected: false })),
    };
    const html = renderConsoleHtml(disconnected, now, undefined, { route: "#/resources" });
    expect(html).toContain("切断");
    expect(html).toContain("claude-local");
    expect(html).toContain("上限: 2");
    expect(html).toContain("有効");
    expect(html).toContain("lse_0123456789abcdef");
    expect(html).toContain("上限: 4");
    expect(html).toContain("使用数: 1");
    const detail = renderConsoleHtml(disconnected, now, undefined, {
      route: "#/resources/mac01",
      executorDetail: {
        executor: disconnected.executors[0] as ConsoleSnapshot["executors"][number],
        leases: disconnected.leases,
        events: disconnected.events,
      },
    });
    expect(detail).toContain("active な lease");
    expect(detail).toContain("切断");
  });
  it("relay.* と ssh.* の出来事が出ず、長い payload が120字で切られる (CN-22)", () => {
    const longPayload = { state: "working", note: "あ".repeat(200) };
    const html = renderConsoleHtml(snapshot, now, undefined, {
      route: "#/tasks/tsk_0123456789abcdef",
      taskDetail: {
        task: snapshot.tasks[0] as ConsoleSnapshot["tasks"][number],
        leases: snapshot.leases,
        artifacts: [],
        events: [
          {
            seq: 3,
            task_id: "tsk_0123456789abcdef",
            lease_id: null,
            type: "relay.open",
            payload: { host: "mac01" },
            created_at: now.toISOString(),
          },
          {
            seq: 2,
            task_id: "tsk_0123456789abcdef",
            lease_id: null,
            type: "ssh.session",
            payload: {},
            created_at: now.toISOString(),
          },
          {
            seq: 1,
            task_id: "tsk_0123456789abcdef",
            lease_id: null,
            type: "worker.status",
            payload: longPayload,
            created_at: now.toISOString(),
          },
        ],
      },
    });
    expect(html).not.toContain("relay.open");
    expect(html).not.toContain("ssh.session");
    expect(html).toContain("worker.status");
    // 1行表示は120字で切れ、全文は details の中だけに出る
    const short = (/worker\.status ([^<]+)<\/p>/.exec(html)?.[1] ?? "").replaceAll("&quot;", '"');
    expect(short.length).toBe(120);
    expect(html).toContain("全文を見る");
  });
});
