import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ConsoleSnapshot } from "@quartetto/core/pure/console";
import { render, screen } from "@testing-library/react";
import type * as React from "react";
import { describe, expect, it } from "vitest";
import { AppView, scrollToLatest } from "../src/ui.js";
import { buildViewModel, conductorStatusText, optimisticMessage, prUrl } from "../src/view.js";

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

type AppExtra = React.ComponentProps<typeof AppView>;
const html = (snap: ConsoleSnapshot, extra: Partial<AppExtra> = {}): string =>
  render(<AppView snapshot={snap} now={now} {...extra} />).container.innerHTML;

const panelOf = (page: string): string => page.slice(page.indexOf('data-panel="'));

describe("画面の描画 (CN-11, CN-24)", () => {
  it("帯の数と判断待ちが右のパネルに出る", () => {
    const page = html(snapshot);
    expect(page).toContain("判断待ち 3");
    expect(page).toContain("止まっている 1");
    const panel = panelOf(page);
    expect(panel).toContain("進めてよいですか");
    expect(panel).toContain('data-action="answer"');
    expect(panel).toContain("はい");
    expect(panel).toContain("マージ可");
    expect(panel).toContain("https://github.com/sample-team/demo/pull/12");
    expect(panel).toContain("判断待ちの作業");
  });
  it("プロジェクト画面では止まっている作業と実行先が出る", () => {
    const page = html(snapshot, { route: "#/projects/demo" });
    expect(page).toContain("止まっている作業");
    expect(page).toContain('<span class="stalled"> 止まっている</span>');
    expect(page).toContain("実行先: mac01");
    expect(page).toContain("Worker: running");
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

describe("会話の表示 (CN-14, CN-24)", () => {
  const withConversation = (over: Partial<ConsoleSnapshot>): ConsoleSnapshot => ({
    ...snapshot,
    ...over,
  });
  const conv = (over: Partial<ConsoleSnapshot>): ConsoleSnapshot =>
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
      ...over,
    });
  it("人間の伝言は右寄せ、返事は左寄せで、未読と受け取り済みとアプリからが付く", () => {
    const page = html(conv({}));
    expect(page).toContain("is-message flex justify-end");
    expect(page).toContain("is-reply flex justify-start");
    expect(page).toContain("未読");
    expect(page).toContain("受け取り済み 12:00");
    expect(page).toContain("アプリから");
    expect(page).toContain("Conductor の返事です");
    expect(page).toContain("data-note-text");
    expect(page).toContain("data-send-note");
    // 判断待ちは会話の中には固定されず、会話の上の細い帯と右のパネルに出る (CN-24)
    const chatList = page.slice(page.indexOf("data-chat-list"), page.indexOf("composer"));
    expect(chatList).not.toContain("進めてよいですか");
    expect(page.indexOf("data-open-panel")).toBeLessThan(page.indexOf("data-chat-list"));
    expect(page).toContain("判断待ち 3 件");
  });
  it("返事は Markdown として描かれ、生の HTML は描かれない (CN-09, CN-24)", () => {
    const page = html(
      conv({
        conversation: [
          {
            kind: "reply",
            id: "cor_0123456789abcdef",
            text: "**太字** です\n\n- 項目1\n- 項目2\n\n<script>alert(1)</script>",
            created_at: now.toISOString(),
            in_reply_to: null,
            turn_id: null,
          },
        ],
      }),
    );
    expect(page).toContain("<strong>太字</strong>");
    expect(page).toContain("<li>項目1</li>");
    expect(page).not.toContain("<script>");
    expect(page).toContain("&lt;script&gt;");
    expect(screen.getByText("太字").tagName).toBe("STRONG");
  });
  it("GFM の表・取り消し線・自動リンクが描かれ、生の HTML は描かれない (CN-09)", () => {
    const { container } = render(
      <AppView
        snapshot={conv({
          conversation: [
            {
              kind: "reply",
              id: "cor_0123456789abcdef",
              text: "| 観点 | 結果 |\n| --- | --- |\n| 速さ | 良い |\n\n~~古い~~ https://example.com\n\n<b>太字タグ</b>",
              created_at: now.toISOString(),
              in_reply_to: null,
              turn_id: null,
            },
          ],
        })}
        now={now}
      />,
    );
    const table = container.querySelector(".markdown table");
    expect(table).not.toBeNull();
    expect(table?.closest(".table-scroll")).not.toBeNull();
    expect(table?.textContent).toContain("観点");
    expect(table?.textContent).toContain("速さ");
    expect(container.querySelector(".markdown del")?.textContent).toBe("古い");
    const link = container.querySelector('.markdown a[href="https://example.com"]');
    expect(link).not.toBeNull();
    expect(container.innerHTML).not.toContain("<b>");
    expect(container.innerHTML).toContain("&lt;b&gt;");
  });
  it("20行を超える返事は先頭20行と「全文を見る」で畳む", () => {
    const long = Array.from({ length: 25 }, (_, i) => `行${i + 1}`).join("\n");
    const page = html(
      conv({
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
    );
    expect(page).toContain("全文を見る");
    expect(page).toContain("行20");
    expect(page).toContain("行25");
  });
  it("送信の直後に一覧へ足され、失敗が表示される (CN-14)", () => {
    const page = html(snapshot, {
      local: { items: [optimisticMessage("今送った一言", now)], error: null },
    });
    expect(page).toContain("今送った一言");
    const failed = html(snapshot, { local: { items: [], error: "理由のテスト" } });
    expect(failed).toContain("送信に失敗しました");
    expect(failed).toContain("理由のテスト");
  });
  it("開いたときに最新の発言までスクロールする (CN-24)", () => {
    const el = { scrollTop: 0, scrollHeight: 1234 };
    scrollToLatest(el);
    expect(el.scrollTop).toBe(1234);
  });
});

describe("Conductor の様子 (CN-15)", () => {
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
    const page = html({
      ...snapshot,
      conductor: conductor({ state: "working", turn_started_at: now.toISOString() }),
    });
    expect(page).toContain("Conductor：作業中（12:00 から）");
  });
  it("heartbeat_at が5分より古いと「Conductor が止まっている」と目立たせる", () => {
    const stale = conductor({
      heartbeat_at: new Date(now.getTime() - 6 * 60_000).toISOString(),
    });
    expect(conductorStatusText(stale, now)).toBe("Conductor が止まっている");
    const page = html({ ...snapshot, conductor: stale });
    expect(page).toContain("Conductor が止まっている");
    expect(page).toContain("conductor-stale");
    const fresh = conductor({ heartbeat_at: new Date(now.getTime() - 4 * 60_000).toISOString() });
    expect(conductorStatusText(fresh, now)).not.toBe("Conductor が止まっている");
  });
});

describe("FIX-42 / CN-24: 3列とサイドバーと詳細", () => {
  it("帯が最初の要素で題名の見出しが無く、3列が左・中央・右の順に並ぶ", async () => {
    const page = html(snapshot);
    const bandEnd = page.indexOf("</header>");
    expect(page.indexOf('<header class="band')).toBeLessThan(page.indexOf("data-sidebar"));
    expect(page.indexOf("data-hamburger")).toBeLessThan(bandEnd);
    expect(page.indexOf("data-panel-toggle")).toBeLessThan(bandEnd);
    expect(page.indexOf("data-sidebar")).toBeLessThan(page.indexOf("data-chat-list"));
    expect(page.indexOf("data-chat-list")).toBeLessThan(page.indexOf('data-panel="'));
    const indexHtml = await readFile(
      join(dirname(fileURLToPath(import.meta.url)), "../index.html"),
      "utf8",
    );
    expect(indexHtml).not.toContain("<h1");
    expect(/<body>\s*<div id="app">/.test(indexHtml)).toBe(true);
    expect(indexHtml).toContain('src="/src/client.tsx"');
    // deploy:console は Vite のビルドを含む (CN-09)
    const pkg = JSON.parse(
      await readFile(join(dirname(fileURLToPath(import.meta.url)), "../package.json"), "utf8"),
    ) as { scripts: Record<string, string> };
    expect(pkg.scripts.build).toBe("vite build");
    expect(pkg.scripts["deploy:console"]).toContain("pnpm build");
  });
  it("1024px以上で3列、未満で右のパネルが畳まれ、768px未満で左右とも畳まれる (CSS)", async () => {
    const css = await readFile(
      join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"),
      "utf8",
    );
    const under1024 = css.slice(css.indexOf("@media (max-width: 1023px)"));
    expect(under1024).toContain(".right-panel");
    expect(under1024).toContain("display: none");
    expect(under1024).toContain(".panel-toggle");
    const under768 = css.slice(css.indexOf("@media (max-width: 767px)"));
    expect(under768).toContain(".sidebar");
    expect(under768).toContain(".hamburger");
    expect(css).toContain(".hamburger {\n  display: none;");
    // 入力欄は画面の下に固定される
    expect(css).toContain(".composer");
    expect(css).toContain("position: sticky");
    expect(css).toContain("bottom: 0");
    // 表の枠だけ横スクロールになる
    expect(css).toContain(".markdown .table-scroll");
    expect(css).toContain("overflow-x: auto");
  });
  it("帯の件数が狭い画面でも1行に収まる (CN-24)", async () => {
    const page = html(snapshot);
    expect(page).toContain("band-counts whitespace-nowrap");
    expect(page).toContain("panel-toggle-label");
    const css = await readFile(
      join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"),
      "utf8",
    );
    expect(css).toContain("flex-wrap: nowrap");
    const under768 = css.slice(css.indexOf("@media (max-width: 767px)"));
    expect(under768).toContain(".panel-toggle-label");
    expect(under768).toContain("display: none");
  });
  it("サイドバーが Conductor・プロジェクト・リソースの3つで、バッジが付く", () => {
    const page = html(snapshot);
    expect(page).toContain('data-nav="conductor"');
    expect(page).toContain('href="#/conductor"');
    expect(page).toContain('href="#/projects/demo"');
    expect(page).toContain("プロジェクト無し");
    expect(page).toContain('href="#/projects/none"');
    expect(page).toContain('data-nav="resources"');
    expect(page).toContain('href="#/resources"');
    expect(page).toContain("タスク 2");
    expect(page).toContain("止まっている 1");
    const withConductor = html({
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
    });
    expect(withConductor.indexOf("Conductor：待機中")).toBeLessThan(
      withConductor.indexOf('data-nav="conductor"'),
    );
  });
  it("# で開くものが決まり、中央は選んだもの1つだけを見せる", () => {
    const projectPage = html(snapshot, { route: "#/projects/demo" });
    expect(projectPage).toContain("止まっている作業");
    expect(projectPage).not.toContain("data-chat-list");
    const nonePage = html(snapshot, { route: "#/projects/none" });
    expect(nonePage).toContain("プロジェクト無し");
    expect(nonePage).toContain("タスクはありません");
    const resourcesPage = html(snapshot, { route: "#/resources" });
    expect(resourcesPage).toContain("Mac1");
    expect(resourcesPage).not.toContain("data-chat-list");
  });
  it("状態の値が日本語の名前で出る (CN-20)", () => {
    const page = html(snapshot, { route: "#/projects/demo" });
    expect(page).toContain("(進行中)");
    expect(page).toContain("(待ち)");
    expect(page).not.toContain("(in_progress)");
    expect(page).not.toContain("(waiting)");
  });
  it("lease の無いタスクに進めて・止めて・やり直してが出ず、lease のあるタスクには出る (CN-21)", () => {
    const leasedOnly: ConsoleSnapshot = {
      ...snapshot,
      tasks: [snapshot.tasks[0] as ConsoleSnapshot["tasks"][number]],
      agenda: [],
      prs: [],
    };
    const leasedPage = html(leasedOnly, { route: "#/projects/demo" });
    expect(leasedPage).toContain("進めて");
    expect(leasedPage).toContain("止めて");
    expect(leasedPage).toContain("やり直して");
    const waitingOnly: ConsoleSnapshot = {
      ...snapshot,
      tasks: [snapshot.tasks[1] as ConsoleSnapshot["tasks"][number]],
      leases: [],
      agenda: [],
      prs: [],
    };
    const waitingPage = html(waitingOnly, { route: "#/projects/demo" });
    expect(waitingPage).not.toContain("進めて");
    expect(waitingPage).not.toContain("止めて");
    expect(waitingPage).not.toContain("やり直して");
  });
  it("重ねて開くパネルは Sheet で出る (CN-09, CN-24)", () => {
    render(<AppView snapshot={snapshot} now={now} panelOpen />);
    // 右のパネル (aside) と Sheet の両方に判断待ちが出る
    expect(screen.getAllByText("進めてよいですか").length).toBeGreaterThanOrEqual(2);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });
  it("判断待ちのタスクに notes の全文と「済んだ」「返事を書く」が右のパネルに付く (CN-21, CN-24)", () => {
    const withNotes: ConsoleSnapshot = {
      ...snapshot,
      tasks: snapshot.tasks.map((t) =>
        t.id === "tsk_fedcba9876543210" ? { ...t, notes: "判断材料の1行目\n判断材料の2行目" } : t,
      ),
    };
    const panel = panelOf(html(withNotes));
    expect(panel).toContain("判断材料の1行目\n判断材料の2行目");
    expect(panel).toContain('data-action="go"');
    expect(panel).toContain('data-text="済んだ"');
    expect(panel).toContain(">済んだ</button>");
    expect(panel).toContain('data-task-note-input="tsk_fedcba9876543210"');
    expect(panel).toContain('data-action="task-note"');
    expect(panel).toContain("返事を書く");
  });
  it("タスクの詳細が task(id) の中身を出す (CN-23)", () => {
    const page = html(snapshot, {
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
    expect(page).toContain("lease と実行先");
    expect(page).toContain("lse_0123456789abcdef");
    expect(page).toContain("sample-team/demo#12");
    expect(page).toContain("直近のイベント");
  });
  it("リソースに実行先ごとのつながり・lease・上限が出て、切れている Mac が「切断」と出る (CN-23)", () => {
    const disconnected: ConsoleSnapshot = {
      ...snapshot,
      executors: snapshot.executors.map((e) => ({ ...e, agent_connected: false })),
    };
    const page = html(disconnected, { route: "#/resources" });
    expect(page).toContain("切断");
    expect(page).toContain("claude-local");
    expect(page).toContain("上限: 2");
    expect(page).toContain("有効");
    expect(page).toContain("lse_0123456789abcdef");
    expect(page).toContain("上限: 4");
    expect(page).toContain("使用数: 1");
    const detail = html(disconnected, {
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
    const page = html(snapshot, {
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
    expect(page).not.toContain("relay.open");
    expect(page).not.toContain("ssh.session");
    expect(page).toContain("worker.status");
    const short = (/worker\.status ([^<]+)<\/p>/.exec(page)?.[1] ?? "").replaceAll("&quot;", '"');
    expect(short.length).toBe(120);
    expect(page).toContain("全文を見る");
  });
});
