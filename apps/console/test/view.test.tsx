import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { artifactHref } from "@quartetto/core/pure/artifact-view";
import type { ConsoleAgentItem, ConsoleSnapshot } from "@quartetto/core/pure/console";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type * as React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { taskMenuItems } from "../src/action-menus.js";
import { agentFromSnapshot, hostFromSnapshot } from "../src/snapshot-details.js";
import { AgentDetailView, AppView, TaskDetailView } from "../src/ui.js";
import {
  artifactRefLabel,
  buildViewModel,
  decisionTitle,
  enterKeyAction,
  finishedTasksOf,
  groupTimelineEvents,
  mergeFinishedTasks,
  parseDecisionContent,
  parseDecisionOption,
  prUrl,
  titleNumber,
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
      title: "シナリオの直し",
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
      agent_id: "mac-a",
      project_id: "demo",
      task_id: "tsk_0123456789abcdef",
      status: "active",
      external_ref: {},
      acquired_at: now.toISOString(),
      updated_at: now.toISOString(),
      latest_worker_status: "running",
      latest_worker_status_at: new Date(now.getTime() - 45 * 60_000).toISOString(),
      activity_text: null,
      last_activity_at: null,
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
  agents: [
    {
      id: "mac-a",
      sort_order: 10,
      kind: "claude",
      name: "Mac1",
      pool_id: null,
      needs: ["tool:claude"],
      abilities: ["coding"],
      max_concurrency: 2,
      config: {},
      enabled: true,
      active: 1,
      fit_host_ids: ["mac-a"],
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    },
  ],
  hosts: [
    {
      id: "mac-a",
      name: "mac-a",
      start: "relay",
      labels: ["os:macos", "tool:claude", "reach:ssh"],
      labels_reported_at: now.toISOString(),
      max_concurrency: 2,
      one_lease_per_project: true,
      config: { ssh_host: "mac-a" },
      enabled: true,
      sort_order: 10,
      active: 1,
      connected: true,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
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
      title: "設定にキーマップを足す",
      url: "https://github.com/sample-team/demo/pull/12",
      draft: false,
      ci: "passed",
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

// リソース画面 の値。台の名前は mac-a・mac-b・win-a とクラウド
const resourcesSnapshot: ConsoleSnapshot = {
  ...snapshot,
  agenda: [],
  tasks: [
    {
      id: "tsk_res1",
      project_id: "ue5",
      parent_id: null,
      title: "SkyRacer：左腕の手首から上（前腕）のねじれを、現実にありうる範囲に直す",
      status: "in_progress",
      notes: "",
      data: {},
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    },
    {
      id: "tsk_res2",
      project_id: "ue5",
      parent_id: null,
      title: "SkyRacer：発砲まわり（銃の揺れ・カメラの揺れ・マズルフラッシュ・ほかの演出）",
      status: "in_progress",
      notes: "",
      data: {},
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    },
  ],
  leases: [
    {
      id: "lse_res1",
      agent_id: "muse",
      host_id: "mac-b",
      project_id: "ue5",
      task_id: "tsk_res1",
      status: "active",
      external_ref: {},
      acquired_at: new Date(now.getTime() - 55 * 60_000).toISOString(),
      updated_at: now.toISOString(),
      latest_worker_status: "running",
      latest_worker_status_at: new Date(now.getTime() - 6 * 60_000).toISOString(),
      activity_text: "実装中",
      last_activity_at: new Date(now.getTime() - 6 * 60_000).toISOString(),
    },
    {
      id: "lse_res2",
      agent_id: "muse",
      host_id: "win-a",
      project_id: "ue5",
      task_id: "tsk_res2",
      status: "active",
      external_ref: {},
      acquired_at: new Date(now.getTime() - 51 * 60_000).toISOString(),
      updated_at: now.toISOString(),
      latest_worker_status: "running",
      latest_worker_status_at: new Date(now.getTime() - 2 * 60_000).toISOString(),
      activity_text: "実装中",
      last_activity_at: new Date(now.getTime() - 2 * 60_000).toISOString(),
    },
  ],
  projects: [
    {
      id: "ue5",
      name: "UE5",
      repo: "sample-team/ue5",
      config: {},
      status: "active",
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    },
  ],
  pools: [
    {
      id: "claude-pool",
      capacity: null,
      paused_until: null,
      description: "Claude の契約枠",
      active: 0,
      usage: {
        windows: [
          { kind: "five_hour", percent_used: 8, resets_at: "2026-11-29T15:00:00.000Z" },
          { kind: "seven_day", percent_used: 32, resets_at: "2026-12-15T15:00:00.000Z" },
        ],
        level: "ok",
        measured_at: now.toISOString(),
      },
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    },
    {
      id: "api-pool",
      capacity: null,
      paused_until: null,
      description: "API の枠",
      active: 0,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    },
    {
      id: "muse-pool",
      capacity: null,
      paused_until: null,
      description: "Muse の契約枠",
      active: 2,
      usage: {
        windows: [
          { kind: "seven_day", percent_used: 89, resets_at: "2026-11-29T15:00:00.000Z" },
          { kind: "extra_tokens", percent_used: 22, resets_at: null },
        ],
        level: "save",
        measured_at: now.toISOString(),
      },
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    },
  ],
  agents: [
    {
      id: "claude",
      kind: "claude",
      name: "Claude",
      pool_id: "claude-pool",
      needs: ["tool:claude"],
      abilities: ["see:image", "send:midway"],
      max_concurrency: null,
      config: {},
      enabled: true,
      sort_order: 20,
      active: 0,
      fit_host_ids: ["mac-a", "mac-b", "win-a", "cloud"],
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    },
    {
      id: "claude-api",
      kind: "claude-api",
      name: "Claude API",
      pool_id: "api-pool",
      needs: ["tool:claude", "reach:ssh"],
      abilities: ["see:image"],
      max_concurrency: 1,
      config: {},
      enabled: true,
      sort_order: 30,
      active: 0,
      fit_host_ids: ["mac-a", "mac-b", "win-a"],
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    },
    {
      id: "muse",
      kind: "muse",
      name: "Muse",
      pool_id: "muse-pool",
      needs: ["reach:ssh"],
      abilities: ["send:midway"],
      max_concurrency: null,
      config: { control_host: "mac-a" },
      enabled: true,
      sort_order: 40,
      active: 2,
      fit_host_ids: ["mac-a", "mac-b", "win-a"],
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    },
  ],
  hosts: [
    {
      id: "mac-a",
      name: "mac-a",
      start: "relay",
      labels: ["os:macos", "tool:claude", "tool:unity", "reach:ssh"],
      labels_reported_at: now.toISOString(),
      max_concurrency: 4,
      one_lease_per_project: false,
      config: { ssh_host: "mac-a" },
      enabled: true,
      sort_order: 10,
      active: 0,
      connected: true,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    },
    {
      id: "mac-b",
      name: "mac-b",
      start: "relay",
      labels: ["os:macos", "tool:claude", "tool:unity", "tool:xcode", "tool:unreal", "reach:ssh"],
      labels_reported_at: now.toISOString(),
      max_concurrency: 2,
      one_lease_per_project: false,
      config: { ssh_host: "mac-b" },
      enabled: true,
      sort_order: 20,
      active: 1,
      connected: true,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    },
    {
      id: "win-a",
      name: "win-a",
      start: "relay",
      labels: ["os:windows", "os:linux", "tool:claude", "tool:unity", "tool:unreal", "reach:ssh"],
      labels_reported_at: now.toISOString(),
      max_concurrency: 3,
      one_lease_per_project: false,
      config: { ssh_host: "win-a" },
      enabled: true,
      sort_order: 30,
      active: 1,
      connected: true,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    },
    {
      id: "cloud",
      name: "クラウド",
      start: "container",
      labels: ["os:linux", "tool:claude"],
      labels_reported_at: now.toISOString(),
      max_concurrency: null,
      one_lease_per_project: false,
      config: { environment_id: "env_x" },
      enabled: true,
      sort_order: 40,
      active: 0,
      connected: null,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    },
  ],
};

type AppExtra = React.ComponentProps<typeof AppView>;
const html = (snap: ConsoleSnapshot, extra: Partial<AppExtra> = {}): string =>
  render(<AppView snapshot={snap} now={now} {...extra} />).container.innerHTML;

function renderPanel(snap: ConsoleSnapshot) {
  const view = render(<AppView snapshot={snap} now={now} panelOpen />);
  const container = Array.from(document.querySelectorAll<HTMLElement>(".panel-sheet")).at(-1);
  if (!container) throw new Error("作業パネルを開けませんでした");
  return { container, unmount: view.unmount };
}

describe("画面の描画 (CN-11, CN-24)", () => {
  it("プロジェクト画面のタスクの項目に状態のチップと相対時刻が付く (手本)", () => {
    const { container } = render(<AppView snapshot={snapshot} now={now} route="#/projects/demo" />);
    const row = container.querySelector('[data-task-row="tsk_0123456789abcdef"]');
    expect(row?.textContent).toContain("シナリオの直し");
    expect(row?.textContent).toContain("進行中");
    expect(row?.textContent).not.toContain("停止中");
    expect(row?.textContent).toContain("45分前");
    expect(row?.querySelector(".status-circle")).not.toBeNull();
  });
  it("view model の数が帯と一致する", () => {
    const vm = buildViewModel(snapshot, now);
    // CN-19: 稼働中は active な lease の数 (1)。マージ可の PR は数えない
    expect(vm.counts).toEqual({ waiting: 2, running: 1 });
    expect(vm.questions).toHaveLength(1);
    expect(vm.waitingTasks).toHaveLength(1);
  });
  it("PR の URL は ref から作る", () => {
    expect(prUrl("sample-team/demo#12")).toBe("https://github.com/sample-team/demo/pull/12");
    expect(prUrl("変なref")).toBeNull();
  });
  it("成果物は PR・コミット・URL の文書を開け、URL はホストだけを出す", () => {
    const doc = "https://claude.ai/artifact/WYCaj8Ys8VLzY99aTqVgob";
    expect(artifactHref("doc", doc, null)).toBe(doc);
    expect(artifactRefLabel("doc", doc)).toBe("claude.ai");
    expect(artifactHref("pr", "sample-team/demo#12", null)).toBe(
      "https://github.com/sample-team/demo/pull/12",
    );
    expect(artifactHref("commit", "8962bf4abc", "sample-team/demo")).toBe(
      "https://github.com/sample-team/demo/commit/8962bf4abc",
    );
    expect(artifactRefLabel("commit", "8962bf4abc")).toBe("8962bf4");
    expect(artifactHref("file", "Source/A.cpp", "sample-team/demo")).toBeNull();
  });
});

describe("FIX-42 / CN-24: 一覧と詳細", () => {
  it("768px未満の見出し行にアイコンボタンが2つある (CN-24)", () => {
    const { container } = render(<AppView snapshot={snapshot} now={now} />);
    const header = container.querySelector(".mobile-header");
    expect(header).not.toBeNull();
    const buttons = header?.querySelectorAll("button.icon-button");
    expect(buttons?.length).toBe(2);
    expect(header?.querySelector("[data-hamburger]")).not.toBeNull();
    expect(header?.querySelector("[data-panel-toggle]")).not.toBeNull();
    expect(header?.textContent).not.toContain("作業パネル");
    expect(header?.querySelector(".mh-name")?.textContent).toBe("稼働状況");
  });
  it("サイドバーが 稼働状況・プロジェクト・リソースの3つで、件数は数字だけで0は出ない", () => {
    const { container } = render(<AppView snapshot={snapshot} now={now} />);
    const sidebar = container.querySelector("[data-sidebar]");
    expect(sidebar?.querySelector('[data-nav="overview"]')).not.toBeNull();
    expect(sidebar?.querySelector('[href="#/"]')).not.toBeNull();
    expect(sidebar?.querySelector('[href="#/projects/demo"]')).not.toBeNull();
    expect(sidebar?.querySelector('[href="#/projects/none"]')).not.toBeNull();
    expect(sidebar?.querySelector('[data-nav="resources"]')).not.toBeNull();
    const demo = sidebar?.querySelector('[href="#/projects/demo"]');
    expect(demo?.textContent).toContain("Demo");
    expect(demo?.textContent).toContain("2");
    expect(demo?.textContent).not.toContain("タスク");
    // 停止中件数の点は出さない
    expect(demo?.querySelector(".status-dot")).toBeNull();
    const none = sidebar?.querySelector('[href="#/projects/none"]');
    expect(none?.textContent?.trim()).toBe("未分類");
    const overviewItem = sidebar?.querySelector('[data-nav="overview"]');
    expect(overviewItem?.querySelector(".count-badge")?.textContent?.trim()).toBe("2");
    expect(sidebar?.querySelector(".badge")).toBeNull();
  });
  it("# で開くものが決まり、中央は選んだもの1つだけを見せる", () => {
    const projectPage = html(snapshot, { route: "#/projects/demo" });
    expect(projectPage).toContain("シナリオの直し");
    const nonePage = html(snapshot, { route: "#/projects/none" });
    expect(nonePage).toContain("未分類");
    expect(nonePage).toContain("タスクはありません");
    const resourcesPage = html(snapshot, { route: "#/resources" });
    expect(resourcesPage).toContain('class="res-title"');
  });
  it("状態の値が日本語の名前で出る (CN-20)", () => {
    const page = html(snapshot, { route: "#/projects/demo" });
    expect(page).toContain("進行中");
    expect(page).toContain("待ち");
    expect(page).not.toContain("in_progress");
    expect(page).not.toContain("(waiting)");
  });
  it("「最近」は出来事の種類でなく人間の文とエージェント・プロジェクトで出る", () => {
    const task = snapshot.tasks[0] as ConsoleSnapshot["tasks"][number];
    const lease = snapshot.leases[0] as ConsoleSnapshot["leases"][number];
    const withEvents: ConsoleSnapshot = {
      ...snapshot,
      events: [
        {
          seq: 4,
          task_id: null,
          lease_id: null,
          type: "artifact",
          payload: { kind: "pr", ref: "sample-team/quartetto#42", from: "approved", to: "merged" },
          created_at: now.toISOString(),
        },
        {
          seq: 3,
          task_id: task.id,
          lease_id: lease.id,
          type: "worker.status",
          payload: { state: "finished" },
          created_at: now.toISOString(),
        },
        {
          seq: 1,
          task_id: task.id,
          lease_id: null,
          type: "lease.acquired",
          payload: { agent_id: lease.agent_id, project_id: task.project_id },
          created_at: now.toISOString(),
        },
      ],
    };
    const { container } = renderPanel(withEvents);
    fireEvent.click(container.querySelector('[data-panel-tab="recent"]') as HTMLElement);
    const panel = container.textContent ?? "";
    expect(panel).toContain(`「${task.title}」完了`);
    expect(panel).toContain(`「${task.title}」開始`);
    expect(panel).toContain("PR quartetto#42 マージ");
    // 種類の文字列そのままは出さない
    expect(panel).not.toContain("worker.status");
    expect(panel).not.toContain("lease.acquired");
    expect(panel).not.toContain("artifact");
    // 選んだカードは is-active で、色の面になる
    const active = container.querySelector('[data-panel-tab="recent"]') as HTMLElement;
    expect(active.className).toContain("is-active");
    expect(active.getAttribute("aria-pressed")).toBe("true");
    // ピルの帯も同じタブを選んでいる
    const pill = container.querySelector('[data-panel-pill="recent"]') as HTMLElement;
    expect(pill.getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector(".panel-tab-pill")?.getAttribute("data-index")).toBe("2");
    // 最近の数字は直近24時間のイベントの数
    expect(active.querySelector(".panel-card-num")?.textContent).toBe("3");
    // タスクの無い PR は GitHub の PR 自体へリンクする
    const prLink = container.querySelector(
      'a[href="https://github.com/sample-team/quartetto/pull/42"]',
    ) as HTMLAnchorElement | null;
    expect(prLink?.textContent).toContain("PR quartetto#42 マージ");
    // 出来事は1行ずつ (アイコン・文・時刻)
    expect(container.querySelectorAll(".panel-event-item")).toHaveLength(3);
  });

  it("重ねて開くパネルは Sheet で出る (CN-09, CN-24)", () => {
    render(<AppView snapshot={snapshot} now={now} panelOpen />);
    // 右のパネル (aside) と Sheet の両方に判断待ちが出る
    expect(screen.getAllByText("進めてよいですか").length).toBeGreaterThanOrEqual(2);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });
  it("判断待ちのタスクに、してほしいことが出て notes は畳まれ、「全文を見る」で開閉できる (CN-21, FIX-50)", () => {
    const withNotes: ConsoleSnapshot = {
      ...snapshot,
      tasks: snapshot.tasks.map((t) =>
        t.id === "tsk_fedcba9876543210"
          ? {
              ...t,
              notes: "判断材料の1行目\n判断材料の2行目",
              data: { waiting_on: "human", summary: "進めてよいか決めてください" },
            }
          : t,
      ),
    };
    const { container } = renderPanel(withNotes);
    const panelEl = container;
    const panel = panelEl.innerHTML;
    expect(panel).toContain("あなたにしてほしいこと");
    expect(panel).toContain("進めてよいか決めてください");
    // notes の全文は最初は畳まれている
    expect(panel).not.toContain("判断材料の1行目");
    expect(panel).toContain("全文を見る");
    const showButton = container.querySelector(
      '[data-show-notes="tsk_fedcba9876543210"]',
    ) as HTMLElement;
    fireEvent.click(showButton);
    expect(panelEl.textContent).toContain("判断材料の1行目");
    expect(panelEl.textContent).toContain("判断材料の2行目");
    expect(showButton.textContent).toContain("閉じる");
    fireEvent.click(showButton);
    expect(panelEl.textContent).not.toContain("判断材料の1行目");
    expect(showButton.textContent).toContain("全文を見る");
  });
  it("判断待ちのタスクは題名と、人間にしてほしいこと (human_action) の面を出す", () => {
    const withAction: ConsoleSnapshot = {
      ...snapshot,
      // 判断 (agenda) があるとカードの2行目は先頭の問いになるので外す
      agenda: [],
      tasks: snapshot.tasks.map((t) =>
        t.id === "tsk_fedcba9876543210"
          ? {
              ...t,
              title: "PlayMode の失敗を直す",
              data: {
                waiting_on: "human",
                summary: "直し終えた。実機の確認だけ残る",
                human_action: "実機で起動して音が出るか確かめてください",
              },
            }
          : t,
      ),
    };
    const { container } = renderPanel(withAction);
    const item = container.querySelector("[data-panel] [data-waiting-task]") as HTMLElement;
    expect(item.querySelector(".panel-item-title")?.textContent).toBe("PlayMode の失敗を直す");
    expect(item.querySelector(".panel-ask-text")?.textContent).toBe(
      "実機で起動して音が出るか確かめてください",
    );
  });
  it("右のパネルの「稼働中」タブに active な lease が動きの有無によらず出る (CN-24)", () => {
    const lease = snapshot.leases[0] as ConsoleSnapshot["leases"][number];
    const moving: ConsoleSnapshot = {
      ...snapshot,
      leases: [
        {
          ...lease,
          activity_text: "画面を撮っています",
          last_activity_at: new Date(now.getTime() - 60_000).toISOString(),
        },
      ],
    };
    const { container } = renderPanel(moving);
    fireEvent.click(container.querySelector('[data-panel-tab="running"]') as HTMLElement);
    const card = container.querySelector("[data-panel] [data-panel-lease]");
    expect(card?.textContent).toContain("シナリオの直し");
    expect(card?.textContent).toContain("Mac1");
    expect(card?.textContent).toContain("画面を撮っています");
    expect(card?.textContent).toContain("最後の動き 1分前");
    // 45分動きの無い lease も稼働中に出る
    const idle = renderPanel(snapshot).container;
    fireEvent.click(idle.querySelector('[data-panel-tab="running"]') as HTMLElement);
    const idleCard = idle.querySelector("[data-panel] [data-panel-lease]") as HTMLElement;
    expect(idleCard.textContent).toContain("シナリオの直し");
    expect(idleCard.textContent).toContain("最後の動き 45分前");
    expect(idleCard.querySelector('button[aria-label="その他の操作"]')).not.toBeNull();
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
        events: snapshot.events as never,
      },
    });
    expect(page).toContain("メモ");
    expect(page).toContain("経過");
    expect(page).toContain("担当");
    expect(page).toContain("Mac1");
    expect(page).toContain("作業中");
    expect(page).toContain("成果物");
    expect(page).toContain("sample-team/demo#12");
    expect(page).not.toContain('"status":');
  });
  it("lease が無いタスクの詳細では3つのボタンが出ず担当の空の状態が出る (手本)", () => {
    const page = html(snapshot, {
      route: "#/tasks/tsk_fedcba9876543210",
      taskDetail: {
        task: snapshot.tasks[1] as ConsoleSnapshot["tasks"][number],
        leases: [],
        artifacts: [],
        events: [],
      },
    });
    expect(page).not.toContain("続けさせる");
    expect(page).not.toContain("やり直させる");
    expect(page).toContain("担当はまだいません");
    expect(page).toContain("成果物はまだありません");
  });
  it("閉じた lease だけのタスクは、担当を「閉じた」と出し、回るアイコンも操作のボタンも出さない", () => {
    const lease = snapshot.leases[0] as ConsoleSnapshot["leases"][number];
    const closed = {
      ...lease,
      status: "released",
      latest_worker_status: "working",
      updated_at: new Date(now.getTime() - 60 * 60_000).toISOString(),
    };
    const page = html(snapshot, {
      route: "#/tasks/tsk_0123456789abcdef",
      taskDetail: {
        task: snapshot.tasks[0] as ConsoleSnapshot["tasks"][number],
        leases: [closed],
        artifacts: [],
        events: [],
      },
    });
    const owner = page.slice(
      page.indexOf('aria-label="担当"'),
      page.indexOf('aria-label="成果物"'),
    );
    expect(owner).toContain("閉じた");
    expect(owner).toContain("終了 ");
    expect(owner).not.toContain("作業中");
    expect(owner).not.toContain("spin");
    expect(owner).not.toContain("続けさせる");
  });
  it("リソースは上の段に枠ごとのエージェント、下の段にホストを出す", () => {
    const { container } = render(
      <AppView snapshot={resourcesSnapshot} now={now} route="#/resources" />,
    );
    const text = container.textContent ?? "";
    expect(text).toContain("接続中のホスト 3");
    expect(text).toContain("2 件が作業中");
    const labels = [...container.querySelectorAll(".res-label")].map((el) =>
      el.textContent?.replace(/\s+/g, ""),
    );
    expect(labels).toEqual(["エージェント3", "ホスト4"]);
    // 枠の並びと状態
    const pools = [...container.querySelectorAll(".res-pool")];
    expect(pools.map((el) => el.querySelector(".res-pool-name")?.textContent)).toEqual([
      "Claude の契約枠",
      "API の枠",
      "Muse の契約枠",
    ]);
    expect(pools[0]?.textContent).toContain("利用できます");
    expect(pools[0]?.textContent).toContain("5 時間");
    expect(pools[0]?.textContent).toContain("8%");
    expect(pools[0]?.textContent).toContain("0:00 に戻る");
    expect(pools[0]?.textContent).toContain("7 日");
    expect(pools[0]?.textContent).toContain("32%");
    expect(pools[0]?.textContent).toContain("12/16 に戻る");
    expect(pools[2]?.textContent).toContain("節約を推奨");
    expect(pools[2]?.textContent).toContain("89%");
    expect(pools[2]?.textContent).toContain("追加の枠");
    expect(pools[2]?.textContent).toContain("22%");
    // エージェントの行: 対応ホストの札と、稼働ホストの点
    const agent = (id: string) => container.querySelector(`[data-agent="${id}"]`);
    const tags = (id: string) =>
      [...(agent(id)?.querySelectorAll(".res-host-tag") ?? [])].map((el) => [
        el.textContent,
        el.classList.contains("is-on"),
      ]);
    expect(agent("claude")?.textContent).toContain("claude で起動 · 実行中も指示可能");
    expect(agent("claude")?.textContent).toContain("実行中のタスクはありません");
    expect(tags("claude")).toEqual([
      ["mac-a", false],
      ["mac-b", false],
      ["win-a", false],
      ["クラウド", false],
    ]);
    expect(agent("claude-api")?.textContent).toContain("claude -p で起動 · 実行中も指示可能");
    expect(agent("claude-api")?.textContent).toContain("0 / 1");
    expect(tags("claude-api")).toEqual([
      ["mac-a", false],
      ["mac-b", false],
      ["win-a", false],
    ]);
    expect(agent("muse")?.textContent).toContain("mac-a のブラウザから操作 · 動画非対応");
    expect(agent("muse")?.textContent).toContain("2 / 上限なし");
    expect(tags("muse")).toEqual([
      ["mac-a", false],
      ["mac-b", true],
      ["win-a", true],
    ]);
    // ホストのカード: 接続・同時実行数・作業の行・最後の動き
    const host = (id: string) => container.querySelector(`[data-host="${id}"]`);
    expect(host("mac-a")?.textContent).toContain("macOS · Unity");
    expect(host("mac-a")?.textContent).toContain("接続中");
    expect(host("mac-a")?.textContent).toContain("0 / 4");
    expect(host("mac-a")?.textContent).toContain("実行中のタスクはありません");
    expect(host("mac-b")?.textContent).toContain("macOS · Unity · Xcode · Unreal");
    expect(host("mac-b")?.textContent).toContain("1 / 2");
    expect(host("mac-b")?.textContent).toContain(
      "SkyRacer：左腕の手首から上（前腕）のねじれを、現実にありうる範囲に直す",
    );
    expect(host("mac-b")?.textContent).toContain("Muse · UE5 · 55分前から");
    expect(host("mac-b")?.textContent).toContain("実装中 · 最終更新 6分前");
    expect(host("win-a")?.textContent).toContain("Windows（WSL）· Unity · Unreal");
    expect(host("win-a")?.textContent).toContain("1 / 3");
    expect(host("win-a")?.textContent).toContain("Muse · UE5 · 51分前から");
    expect(host("win-a")?.textContent).toContain("実装中 · 最終更新 2分前");
    expect(host("cloud")?.textContent).toContain("Linux · タスクごとにコンテナを作成");
    expect(host("cloud")?.textContent).toContain("実行中のタスクはありません");
    expect(host("cloud")?.textContent).not.toContain("同時実行数");
    expect(host("cloud")?.querySelector(".chip")).toBeNull();
    // 台の名前からホストの詳細へ行ける。エージェントの名前と対応ホストの札も詳細へのリンク
    expect(host("mac-b")?.querySelector("a")?.getAttribute("href")).toBe("#/resources/hosts/mac-b");
    expect(agent("claude")?.querySelector(".res-name a")?.getAttribute("href")).toBe(
      "#/resources/agents/claude",
    );
    expect(agent("muse")?.querySelector(".res-host-tag")?.getAttribute("href")).toBe(
      "#/resources/hosts/mac-a",
    );
  });
  it("Claude API の下に提供先を一段下げて並べ、Codex はエージェントの1行で出す (手本)", () => {
    const withProviders: ConsoleSnapshot = {
      ...resourcesSnapshot,
      pools: [
        ...resourcesSnapshot.pools,
        {
          id: "chatgpt-pool",
          capacity: null,
          paused_until: null,
          description: "ChatGPT の契約枠",
          active: 0,
          created_at: now.toISOString(),
          updated_at: now.toISOString(),
        },
      ],
      agents: [
        ...(resourcesSnapshot.agents ?? []).map((a) =>
          a.kind === "claude-api" ? { ...a, id: "api-worker", pool_id: null } : a,
        ),
        {
          id: "codex",
          kind: "codex",
          name: "Codex",
          pool_id: "chatgpt-pool",
          needs: ["tool:codex"],
          abilities: ["see:image"],
          max_concurrency: null,
          config: { model: null },
          enabled: true,
          sort_order: 50,
          active: 0,
          fit_host_ids: ["mac-a", "mac-b"],
          created_at: now.toISOString(),
          updated_at: now.toISOString(),
        },
      ],
      providers: [
        {
          id: "anthropic",
          name: "Anthropic",
          pool_id: "api-pool",
          enabled: true,
          sort_order: 10,
          max_concurrency: 1,
          active: 0,
          model: null,
          key_host_count: 2,
          last_used_at: new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString(),
          created_at: now.toISOString(),
          updated_at: now.toISOString(),
        },
        {
          id: "openrouter",
          name: "OpenRouter",
          pool_id: null,
          enabled: true,
          sort_order: 20,
          max_concurrency: 1,
          active: 0,
          model: "provider/model-x:free",
          key_host_count: 1,
          last_used_at: new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000).toISOString(),
          created_at: now.toISOString(),
          updated_at: now.toISOString(),
        },
        {
          id: "zai",
          name: "Z.AI",
          pool_id: null,
          enabled: false,
          sort_order: 30,
          max_concurrency: 1,
          active: 0,
          model: null,
          key_host_count: 0,
          last_used_at: null,
          created_at: now.toISOString(),
          updated_at: now.toISOString(),
        },
      ],
    };
    const { container } = render(
      <AppView snapshot={withProviders} now={now} route="#/resources" />,
    );
    const apiCard = container.querySelector('[data-agent="api-worker"]')?.closest(".res-pool");
    expect(apiCard?.querySelector(".res-pool-name")?.textContent).toBe("API の枠");
    expect(apiCard?.querySelectorAll("[data-provider]")).toHaveLength(3);
    expect(apiCard?.querySelectorAll("[data-agent]")).toHaveLength(1);
    expect(container.querySelectorAll('[aria-label="API の枠"]')).toHaveLength(1);
    const rows = [...container.querySelectorAll(".res-prov")];
    expect(rows.map((el) => el.querySelector(".res-prov-name")?.textContent)).toEqual([
      "Anthropic",
      "OpenRouter",
      "Z.AI",
    ]);
    expect(rows.map((el) => el.querySelector(".res-prio")?.textContent)).toEqual(["1", "2", "3"]);
    expect(rows[0]?.textContent).toContain("使う");
    expect(rows[0]?.textContent).toContain("API キー設定済みのホスト 2");
    expect(rows[0]?.textContent).toContain("最後に使った 2時間前");
    expect(rows[2]?.textContent).toContain("無効");
    expect(rows[2]?.classList.contains("res-dim")).toBe(true);
    expect(container.querySelector('button[aria-label="OpenRouter の設定"]')).not.toBeNull();
    const codex = container.querySelector('[data-agent="codex"]');
    expect(codex?.textContent).toContain("Codex");
    expect(container.textContent).toContain("ChatGPT の契約枠");
  });
  it("切れている台は赤い「切断」チップ、エージェントの詳細はそのまま出る (CN-23, 手本)", () => {
    const disconnected: ConsoleSnapshot = {
      ...resourcesSnapshot,
      hosts: (resourcesSnapshot.hosts ?? []).map((h) =>
        h.id === "mac-b" ? { ...h, connected: false } : h,
      ),
    };
    const { container } = render(<AppView snapshot={disconnected} now={now} route="#/resources" />);
    const card = container.querySelector('[data-host="mac-b"]');
    expect(card?.querySelector(".chip-red")?.textContent).toContain("切断");
    const detail = html(snapshot, {
      route: "#/resources/agents/mac-a",
      agentDetail: {
        agent: (snapshot.agents ?? [])[0] as NonNullable<ConsoleSnapshot["agents"]>[number],
        leases: snapshot.leases,
        events: snapshot.events as never,
      },
    });
    expect(detail).toContain("実行履歴");
    expect(detail).toContain("作業中");
    expect(detail).not.toContain('"status":');
  });
  it("Muse の pool は 7 日と追加の枠 (残量) を Claude と同じメーターで出す", () => {
    const withMusePool: ConsoleSnapshot = {
      ...snapshot,
      pools: [
        {
          id: "muse-subscription",
          capacity: null,
          paused_until: null,
          description: "Muse の契約枠",
          active: 0,
          usage: {
            windows: [
              { kind: "seven_day", percent_used: 100, resets_at: "2026-12-03T15:00:00.000Z" },
              {
                kind: "extra_tokens",
                percent_used: 19,
                resets_at: null,
                remaining: "残り32億トークン",
              },
            ],
            level: "stop",
            measured_at: now.toISOString(),
          },
          created_at: now.toISOString(),
          updated_at: now.toISOString(),
        },
      ],
    };
    const { container } = render(<AppView snapshot={withMusePool} now={now} route="#/resources" />);
    expect(container.textContent).toContain("Muse の契約枠");
    expect(container.textContent).toContain("7 日");
    expect(container.textContent).toContain("追加の枠");
    expect(container.textContent).toContain("残り32億トークン");
    expect(container.textContent).toContain("追加の枠を利用可能");
  });
  it("作業の無い台は空の状態、上限が無いホストは同時実行数を出さない (手本)", () => {
    const idle: ConsoleSnapshot = {
      ...resourcesSnapshot,
      leases: [],
      agents: [],
      pools: [],
      hosts: (resourcesSnapshot.hosts ?? []).filter((h) => h.id === "cloud"),
    };
    const { container } = render(<AppView snapshot={idle} now={now} route="#/resources" />);
    const card = container.querySelector('[data-host="cloud"]');
    expect(card?.textContent).toContain("実行中のタスクはありません");
    expect(card?.textContent).not.toContain("同時実行数");
    expect(card?.querySelector(".chip")).toBeNull();
  });
  it("経過に relay.* と ssh.* と JSON が出ず、worker.status が日本語の文で出る (CN-22, 手本)", () => {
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
            payload: { host: "mac-a" },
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
    // payload の JSON は出さず、文で出す
    expect(page).not.toContain("worker.status");
    expect(page).not.toContain("あ".repeat(50));
    expect(page).not.toContain('"note"');
    expect(page).toContain("作業中");
  });
});

describe("読み込み中", () => {
  it("初回読み込みの状態を支援技術に伝える", async () => {
    const indexHtml = await readFile(
      join(dirname(fileURLToPath(import.meta.url)), "../index.html"),
      "utf8",
    );
    expect(indexHtml).toContain('role="status"');
    expect(indexHtml).toContain("稼働状況を読み込んでいます");
    expect(indexHtml).toContain("prefers-reduced-motion");
  });
  it("favicon はヘッダーの四角いアイコン (.logo-mark) と同じ図", async () => {
    const indexHtml = await readFile(
      join(dirname(fileURLToPath(import.meta.url)), "../index.html"),
      "utf8",
    );
    expect(indexHtml).toContain('rel="icon"');
    expect(indexHtml).toContain("image/svg+xml");
    // 角丸四角 (rx=8) に 2x2 の点、右下だけ青 (#8ab8f0) — .logo-mark の geometry と色
    expect(indexHtml).toContain("rx='8'");
    expect(indexHtml).toContain("%238ab8f0");
    expect(indexHtml).toContain("cx='9.5'");
    expect(indexHtml).toContain("cx='18.5'");
  });
  it("最初の snapshot の後にスケルトンは出ない", () => {
    const { container } = render(<AppView snapshot={snapshot} now={now} />);
    expect(container.querySelector(".sk")).toBeNull();
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
  });
  it("詳細の読み込み中はその画面の形のスケルトンが出る", () => {
    const { container } = render(
      <AppView snapshot={snapshot} now={now} route="#/tasks/tsk_0123456789abcdef" detailLoading />,
    );
    expect(container.querySelector(".sk")).not.toBeNull();
    expect(container.querySelector("[aria-busy]")).not.toBeNull();
    const { container: done } = render(
      <AppView
        snapshot={snapshot}
        now={now}
        route="#/tasks/tsk_0123456789abcdef"
        taskDetail={{
          task: snapshot.tasks[0] as ConsoleSnapshot["tasks"][number],
          leases: [],
          artifacts: [],
          events: [],
        }}
      />,
    );
    expect(done.querySelector(".sk")).toBeNull();
  });
});

describe("リソースの変更通知", () => {
  it("client.tsx に30秒の setInterval は無く、/api/wait の長い待ち受けで読み直す", async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const client = await readFile(join(here, "../src/client.tsx"), "utf8");
    expect(client).not.toContain("setInterval");
    expect(client).toContain("/api/wait");
    expect(client).toContain("watchLoop");
    // 隠れたタブは変化を受けても読み直さず、表に出たときに読む (D1 の読み取りを抑える)
    expect(client).toContain("!document.hidden && (body.changed || stale || syncError)");
    expect(client).toContain('addEventListener("visibilitychange"');
  });
});

describe("サイドバーのリソース", () => {
  it("エージェントへのリンクは無く、台のチップが台の数だけあり、作業中の数が出る", () => {
    const snap: ConsoleSnapshot = {
      ...resourcesSnapshot,
      hosts: (resourcesSnapshot.hosts ?? []).map((h) =>
        h.id === "win-a" ? { ...h, connected: false } : h,
      ),
    };
    const { container } = render(<AppView snapshot={snap} now={now} />);
    const nav = container.querySelector("nav");
    expect(nav?.querySelectorAll("[data-nav='agent']")).toHaveLength(0);
    expect(nav?.querySelectorAll("a[href^='#/resources/']")).toHaveLength(0);
    const resources = nav?.querySelector("[data-nav='resources']");
    const chips = resources?.querySelectorAll("[data-host-chip]") ?? [];
    expect([...chips].map((c) => c.getAttribute("title"))).toEqual([
      "mac-a：接続中",
      "mac-b：接続中",
      "win-a：切断",
      "クラウド：待機",
    ]);
    expect(resources?.querySelector("[data-exec-chip]")).toBeNull();
    const working = snap.leases.filter((l) => l.status === "active").length;
    expect(resources?.textContent).toContain(`${working} 件作業中`);
    expect(nav?.querySelector(".exec-avatar")).toBeNull();
  });
});

describe("経過の並び (新しい順)", () => {
  // Hub は seq DESC (新しい順) で返す。その並びをそのまま出すこと
  const descEvents = [
    {
      seq: 3,
      agent_id: "mac-a",
      host_id: "mac-a",
      task_title: "シナリオの直し",
      task_id: "tsk_0123456789abcdef",
      lease_id: "lse_0123456789abcdef",
      type: "worker.status",
      payload: { state: "finished" },
      created_at: now.toISOString(),
    },
    {
      seq: 2,
      agent_id: "mac-a",
      host_id: "mac-a",
      task_title: "シナリオの直し",
      task_id: "tsk_0123456789abcdef",
      lease_id: "lse_0123456789abcdef",
      type: "worker.status",
      payload: { state: "working" },
      created_at: now.toISOString(),
    },
    {
      seq: 1,
      agent_id: "mac-a",
      host_id: "mac-a",
      task_title: "シナリオの直し",
      task_id: "tsk_0123456789abcdef",
      lease_id: "lse_0123456789abcdef",
      type: "lease.acquired",
      payload: {},
      created_at: now.toISOString(),
    },
  ];
  const timelineTitles = (container: HTMLElement) =>
    Array.from(container.querySelectorAll(".timeline .tl-title, .rd-tl-title")).map(
      (el) => el.textContent,
    );

  it("タスクの詳細の経過はいちばん上が最も新しい", () => {
    const { container } = render(
      <AppView
        snapshot={snapshot}
        now={now}
        route="#/tasks/tsk_0123456789abcdef"
        taskDetail={{
          task: snapshot.tasks[0] as ConsoleSnapshot["tasks"][number],
          leases: snapshot.leases,
          artifacts: [],
          events: descEvents as never,
        }}
      />,
    );
    // タスクの画面ではタスク名を繰り返さず、担当の名前で始める
    expect(timelineTitles(container)).toEqual(["Mac1 が完了", "Mac1 が作業中", "Mac1 が開始"]);
  });

  it("詳細を取得できないときも別のエージェントの経過を混ぜない", () => {
    const lease = snapshot.leases[0] as ConsoleSnapshot["leases"][number];
    const second = { ...lease, id: "lse_fedcba9876543210", agent_id: "other" };
    const events = descEvents.map((event) =>
      event.seq === 2 ? { ...event, lease_id: second.id } : event,
    );
    const { container } = render(
      <AppView
        snapshot={{ ...snapshot, leases: [lease, second], events }}
        now={now}
        route={{ kind: "agent", agentId: lease.agent_id as string }}
      />,
    );
    expect(timelineTitles(container)).toHaveLength(2);
  });

  it("エージェントの詳細の経過はいちばん上が最も新しい", async () => {
    const { AgentDetailView } = await import("../src/ui.js");
    const { container } = render(
      <AgentDetailView
        snapshot={snapshot}
        now={now}
        detail={{
          agent: (snapshot.agents ?? [])[0] as NonNullable<ConsoleSnapshot["agents"]>[number],
          leases: snapshot.leases,
          events: descEvents as never,
        }}
      />,
    );
    expect(timelineTitles(container)).toEqual([
      "Mac1 が作業を終えました",
      "Mac1 が作業中です",
      "Mac1 が作業を始めました",
    ]);
  });

  it("最近のイベントは新しい順の先頭8件で、いちばん上が最も新しい", () => {
    const many: ConsoleSnapshot["events"] = Array.from({ length: 10 }, (_, i) => ({
      seq: 10 - i,
      task_id: null,
      lease_id: null,
      type: `custom.${10 - i}`,
      payload: {},
      created_at: now.toISOString(),
    }));
    const { container } = renderPanel({ ...snapshot, events: many });
    const tab = container.querySelector('[data-panel-tab="recent"]');
    expect(tab).toBeTruthy();
    fireEvent.click(tab as HTMLButtonElement);
    const titles = Array.from(container.querySelectorAll(".panel-event-item .activity-title")).map(
      (el) => el.textContent,
    );
    expect(titles).toHaveLength(8);
    expect(titles[0]).toBe("custom.10");
    expect(titles).not.toContain("custom.2");
    expect(titles).not.toContain("custom.1");
  });
});

describe("検索のパレット", () => {
  it("⌘K と Ctrl+K が検索のキーで、検索ボタンがサイドバーにある", async () => {
    const { isSearchShortcut, matchSegments } = await import("../src/view.js");
    expect(isSearchShortcut({ metaKey: true, ctrlKey: false, key: "k" })).toBe(true);
    expect(isSearchShortcut({ metaKey: false, ctrlKey: true, key: "K" })).toBe(true);
    expect(isSearchShortcut({ metaKey: false, ctrlKey: false, key: "k" })).toBe(false);
    expect(matchSegments("Console を見やすくする", "見やすく")).toEqual([
      { text: "Console を", hit: false },
      { text: "見やすく", hit: true },
      { text: "する", hit: false },
    ]);
    const { container } = render(<AppView snapshot={snapshot} now={now} />);
    expect(container.querySelector("[data-search-open]")).not.toBeNull();
    const client = await readFile(
      join(dirname(fileURLToPath(import.meta.url)), "../src/client.tsx"),
      "utf8",
    );
    expect(client).toContain("isSearchShortcut");
    expect(client).toContain("/api/search?q=");
  });

  it("開くとタスク・プロジェクト・エージェント・移動のグループが出る", () => {
    render(<AppView snapshot={snapshot} now={now} searchOpen onSearchOpenChange={() => {}} />);
    expect(screen.getByPlaceholderText("タスク・プロジェクト・エージェントを探す")).not.toBeNull();
    const headings = Array.from(document.querySelectorAll("[cmdk-group-heading]")).map(
      (el) => el.textContent,
    );
    expect(headings).toEqual(["タスク", "プロジェクト", "エージェント", "移動"]);
    expect(document.querySelector("[cmdk-list]")?.textContent).toContain("シナリオの直し");
    expect(document.querySelector("[cmdk-list]")?.textContent).toContain("稼働状況");
  });

  it("打つとタスクを探し、Enter でその # へ移る", async () => {
    const onSearchOpenChange = vi.fn();
    const onSearchTasks = vi.fn(async () => snapshot.tasks);
    render(
      <AppView
        snapshot={snapshot}
        now={now}
        searchOpen
        onSearchOpenChange={onSearchOpenChange}
        onSearchTasks={onSearchTasks}
      />,
    );
    const input = screen.getByPlaceholderText("タスク・プロジェクト・エージェントを探す");
    fireEvent.change(input, { target: { value: "判断" } });
    await screen.findAllByText("判断待ちの作業");
    expect(document.querySelector("[cmdk-list]")?.textContent).not.toContain("シナリオの直し");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(window.location.hash).toBe("#/tasks/tsk_fedcba9876543210");
    expect(onSearchOpenChange).toHaveBeenCalledWith(false);
  });

  it("esc で閉じ、見つからなければ空の状態を出す", async () => {
    const onSearchOpenChange = vi.fn();
    render(
      <AppView
        snapshot={snapshot}
        now={now}
        searchOpen
        onSearchOpenChange={onSearchOpenChange}
        onSearchTasks={async () => []}
      />,
    );
    const input = screen.getByPlaceholderText("タスク・プロジェクト・エージェントを探す");
    fireEvent.change(input, { target: { value: "zzz" } });
    await screen.findByText("見つかりません");
    fireEvent.keyDown(document, { key: "Escape", code: "Escape" });
    expect(onSearchOpenChange).toHaveBeenCalledWith(false);
  });
});

describe("エージェントとホストの詳細", () => {
  const minsAgo = (m: number) => new Date(now.getTime() - m * 60_000).toISOString();
  const task = (id: string, project_id: string, title: string) => ({
    id,
    project_id,
    parent_id: null,
    title,
    status: "in_progress",
    notes: "",
    data: {},
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
  });
  const lease = (
    id: string,
    agent_id: string,
    host_id: string,
    project_id: string,
    task_id: string,
    mins: number,
    state: string,
  ) => ({
    id,
    agent_id,
    host_id,
    project_id,
    task_id,
    status: "active",
    external_ref: {},
    acquired_at: minsAgo(mins),
    updated_at: now.toISOString(),
    latest_worker_status: state,
    latest_worker_status_at: now.toISOString(),
    activity_text: null,
    last_activity_at: null,
  });
  const detailSnapshot: ConsoleSnapshot = {
    ...resourcesSnapshot,
    tasks: [
      ...resourcesSnapshot.tasks,
      task("tsk_rd1", "quartetto", "確認事項画面の期限のチップを、残り時間で出し分ける"),
      task("tsk_rd2", "quartetto", "Console：エージェントとホストの詳細画面を描く"),
      task("tsk_rd3", "quartetto", "作業の配り方を見直す"),
    ],
    projects: [
      ...(resourcesSnapshot.projects ?? []),
      {
        id: "quartetto",
        name: "quartetto",
        repo: "sample-team/quartetto",
        config: {},
        status: "active",
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
      },
    ],
    leases: [
      lease("lse_rd1", "claude", "mac-a", "quartetto", "tsk_rd1", 18, "needs_input"),
      lease("lse_rd2", "claude", "mac-b", "quartetto", "tsk_rd2", 42, "working"),
      lease("lse_rd3", "muse", "mac-b", "ue5", "tsk_res1", 55, "working"),
      lease("lse_rd4", "muse", "win-a", "ue5", "tsk_res2", 51, "working"),
    ],
    agents: (resourcesSnapshot.agents ?? []).map((a) =>
      a.id === "claude"
        ? { ...a, active: 2 }
        : a.id === "claude-api"
          ? { ...a, needs: ["tool:claude", "reach:ssh", "key:anthropic-api"], fit_host_ids: [] }
          : a,
    ),
    hosts: (resourcesSnapshot.hosts ?? []).map((h) =>
      h.id === "mac-a"
        ? {
            ...h,
            max_concurrency: 2,
            one_lease_per_project: true,
            active: 1,
            labels_reported_at: minsAgo(3),
          }
        : h.id === "mac-b"
          ? { ...h, active: 2, labels_reported_at: minsAgo(5) }
          : h.id === "win-a"
            ? { ...h, labels_reported_at: minsAgo(2) }
            : { ...h, name: "cloud", labels_reported_at: minsAgo(26) },
    ),
  };
  const event = (
    seq: number,
    agent_id: string,
    host_id: string,
    type: string,
    payload: Record<string, unknown>,
    task_title: string,
    mins: number,
  ) => ({
    seq,
    task_id: null,
    lease_id: `lse_rd${seq}`,
    type,
    payload,
    created_at: minsAgo(mins),
    task_title,
    agent_id,
    host_id,
  });
  it("会話リンクは検証済みの担当と URL の組み合わせだけに表示する", () => {
    const labels = (kind: string, url: string) => {
      const current = lease("lse_link", kind, "mac-b", "ue5", "tsk_link", 55, "working");
      const snapshot = {
        ...detailSnapshot,
        leases: [{ ...current, external_ref: { task_url: url } }],
      };
      return taskMenuItems(snapshot, task("tsk_link", "ue5", "リンク"), false).map(
        (item) => item.label,
      );
    };
    const url = "https://muse.ai/thread/valid-id";
    expect(labels("muse", url)).toContain("Muse で開く");
    expect(labels("muse", "https://other.example/")).not.toContain("Muse で開く");
    expect(labels("claude", url)).not.toContain("Muse で開く");
  });

  it("取得済みの一覧からエージェントとホストの経過を補うときは、該当する作業だけを新しい順に出す", () => {
    const data = {
      ...detailSnapshot,
      events: [3, 2, 1].map((seq) => ({
        ...event(seq, "", "", "lease.acquired", {}, "", seq),
        task_id: `tsk_rd${seq}`,
      })),
    };
    const agent = agentFromSnapshot(data, "claude");
    const host = hostFromSnapshot(data, "mac-b");
    expect(agent?.events.map((e) => e.seq)).toEqual([2, 1]);
    expect(host?.events.map((e) => e.seq)).toEqual([3, 2]);
    expect(host?.events[1]).toMatchObject({
      task_title: "Console：エージェントとホストの詳細画面を描く",
      agent_id: "claude",
      host_id: "mac-b",
    });
  });

  const allEvents = [
    event(
      100,
      "claude",
      "mac-a",
      "worker.status",
      { state: "needs_input" },
      "確認事項画面の期限のチップを、残り時間で出し分ける",
      3,
    ),
    event(
      99,
      "claude",
      "mac-b",
      "worker.status",
      { state: "working" },
      "Console：エージェントとホストの詳細画面を描く",
      12,
    ),
    event(
      98,
      "muse",
      "mac-b",
      "worker.status",
      { state: "working" },
      "SkyRacer：左腕の手首から上（前腕）のねじれを、現実にありうる範囲に直す",
      6,
    ),
    event(
      97,
      "muse",
      "mac-b",
      "lease.acquired",
      {},
      "SkyRacer：左腕の手首から上（前腕）のねじれを、現実にありうる範囲に直す",
      55,
    ),
    event(96, "claude-api", "cloud", "worker.status", { state: "finished" }, "終わった作業", 20),
    event(95, "claude-api", "cloud", "lease.acquired", {}, "終わった作業", 80),
  ];
  const agentDetail = (id: string) => ({
    agent: (detailSnapshot.agents ?? []).find((a) => a.id === id) as NonNullable<
      ConsoleSnapshot["agents"]
    >[number],
    leases: detailSnapshot.leases.filter((l) => l.agent_id === id),
    events: allEvents.filter((e) => e.agent_id === id),
  });
  const hostDetail = (id: string) => ({
    host: (detailSnapshot.hosts ?? []).find((h) => h.id === id) as NonNullable<
      ConsoleSnapshot["hosts"]
    >[number],
    leases: detailSnapshot.leases.filter((l) => l.host_id === id),
    events: allEvents.filter((e) => e.host_id === id),
  });
  const section = (container: HTMLElement, title: string) =>
    container.querySelector(`section[aria-label="${title}"]`);

  it("Claude: 見出し・枠の帯・対応ホスト・条件・設定・作業中・経過", () => {
    const { container } = render(
      <AppView
        snapshot={detailSnapshot}
        now={now}
        route="#/resources/agents/claude"
        agentDetail={agentDetail("claude")}
      />,
    );
    const text = container.textContent ?? "";
    expect(container.querySelector(".rd-head-name")?.textContent).toBe("Claude");
    expect(text).toContain("有効");
    expect(text).toContain("作業中 2 / 上限なし");
    const pool = section(container, "枠");
    expect(pool?.textContent).toContain("Claude の契約枠");
    expect(pool?.textContent).toContain("利用できます");
    expect(pool?.textContent).toContain("5 時間");
    expect(pool?.textContent).toContain("8%");
    expect(pool?.textContent).toContain("0:00 に戻る");
    expect(pool?.textContent).toContain("7 日");
    expect(pool?.textContent).toContain("32%");
    expect(pool?.textContent).toContain("12/16 に戻る");
    const fit = section(container, "対応ホスト");
    expect(fit?.textContent).toContain("mac-a");
    expect(fit?.textContent).toContain("1 / 2");
    expect(fit?.textContent).toContain("2 / 2");
    expect(fit?.textContent).toContain("未接続");
    expect(fit?.textContent).toContain("0 / 上限なし");
    expect(fit?.textContent).toContain("確認事項画面の期限のチップを、残り時間で出し分ける");
    expect(fit?.textContent).not.toContain("要件を満たさないホスト");
    const cond = section(container, "条件");
    expect(cond?.textContent).toContain("必須ラベル");
    expect(cond?.textContent).toContain("tool:claude");
    expect(cond?.textContent).toContain("対応機能");
    expect(cond?.textContent).toContain("see:image");
    expect(cond?.textContent).toContain("send:midway");
    expect(section(container, "設定")?.textContent).toContain("タスク種別に応じて選択");
    const work = section(container, "作業中");
    expect(work?.textContent).toContain("要対応");
    expect(work?.textContent).toContain("18分前から");
    expect(work?.textContent).toContain("42分前から");
    expect(work?.textContent).toContain("quartetto");
    // 要対応が先
    expect((work?.textContent ?? "").indexOf("確認事項画面")).toBeLessThan(
      (work?.textContent ?? "").indexOf("Console："),
    );
    const timeline = section(container, "実行履歴");
    expect(timeline?.textContent).toContain("Claude が対応を求めています");
    expect(timeline?.textContent).toContain("3分前");
    expect(timeline?.textContent).toContain(
      "確認事項画面の期限のチップを、残り時間で出し分ける · mac-a",
    );
    expect(timeline?.textContent).toContain("Claude が作業中です");
  });

  it("Claude API: 帯の無い枠・対応ホストなし・要件を満たさないグループの足りないもの", () => {
    const { container } = render(
      <AppView
        snapshot={detailSnapshot}
        now={now}
        route="#/resources/agents/claude-api"
        agentDetail={agentDetail("claude-api")}
      />,
    );
    const text = container.textContent ?? "";
    expect(text).toContain("作業中 0 / 1");
    const pool = section(container, "枠");
    expect(pool?.textContent).toContain("API の枠");
    expect(pool?.textContent).toContain("利用できます");
    expect(pool?.querySelector(".res-meter")).toBeNull();
    const fit = section(container, "対応ホスト");
    expect(fit?.textContent).toContain("対応ホストはありません");
    const bundle = fit?.querySelector(".rd-bundle-btn") as HTMLButtonElement;
    expect(bundle.textContent).toContain("要件を満たさないホスト 4");
    const panel = document.getElementById(bundle.getAttribute("aria-controls") ?? "");
    expect(bundle.getAttribute("aria-expanded")).toBe("false");
    expect(panel?.hasAttribute("inert")).toBe(true);
    fireEvent.click(bundle);
    expect(bundle.getAttribute("aria-expanded")).toBe("true");
    expect(panel?.hasAttribute("inert")).toBe(false);
    const rows = [...(fit?.querySelectorAll(".rd-row-unfit") ?? [])].map((el) => el.textContent);
    expect(rows[0]).toContain("mac-a");
    expect(rows[0]).toContain("key:anthropic-api");
    expect(rows[3]).toContain("cloud");
    expect(rows[3]).toContain("reach:ssh");
    expect(rows[3]).toContain("key:anthropic-api");
    expect(section(container, "作業中")?.textContent).toContain("実行中のタスクはありません");
    expect(section(container, "実行履歴")?.textContent).toContain("Claude API が作業を終えました");
    expect(section(container, "実行履歴")?.textContent).toContain("終わった作業 · cloud");
  });

  it.each([null, "custom-plan"])(
    "Codex の契約枠 %s を一覧と詳細で表示し、サイドバーは Claude 専用に保つ",
    (poolId) => {
      const agent = {
        ...agentDetail("claude").agent,
        id: "codex",
        kind: "codex" as const,
        name: "Codex",
        pool_id: poolId,
        config: { cli_path: "codex", model: null },
      };
      const plan = {
        id: poolId ?? "chatgpt-subscription",
        description: "ChatGPT の契約枠",
        capacity: null,
        active: 0,
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
        paused_until: new Date(now.getTime() + 3600_000).toISOString(),
        usage: {
          level: "ok" as const,
          measured_at: now.toISOString(),
          windows: [
            {
              kind: "seven_day",
              percent_used: 62,
              resets_at: new Date(now.getTime() + 7200_000).toISOString(),
            },
          ],
        },
      };
      const snapshot = { ...detailSnapshot, agents: [agent], pools: [plan] };
      const view = render(<AppView snapshot={snapshot} now={now} route="#/resources" />);
      const card = view.container.querySelector('[data-agent="codex"]')?.closest(".res-pool");
      expect(card?.querySelectorAll('[role="meter"]')).toHaveLength(1);
      expect(
        card?.querySelector('[aria-label="7 日の使用率"]')?.getAttribute("aria-valuenow"),
      ).toBe("62");
      expect(card?.textContent).toContain("に戻る");
      expect(card?.textContent).not.toContain("Claude");
      expect(view.container.querySelector("[data-sidebar-claude-usage]")).toBeNull();
      plan.usage.windows = [{ kind: "minutes_15", percent_used: 4, resets_at: now.toISOString() }];
      view.rerender(
        <AppView
          snapshot={snapshot}
          now={now}
          route="#/resources/agents/codex"
          agentDetail={{ agent, leases: [], events: [] }}
        />,
      );
      expect(section(view.container, "枠")?.textContent).toContain("15分");
      expect(section(view.container, "枠")?.textContent).toContain("4%");
    },
  );

  it("使用量の取得失敗と更新の途絶を区別し、停止中も直近の取得時刻を残す", () => {
    const snapshot = structuredClone(detailSnapshot);
    const pool = snapshot.pools.find((p) => p.id === "muse-pool");
    if (!pool?.usage) throw new Error("Muse の使用量がありません");
    const list = (at: Date) => <AppView snapshot={snapshot} now={at} route="#/resources" />;
    const view = render(list(new Date(+now + 30 * 60000)));
    const card = () => view.container.querySelector('[data-agent="muse"]')?.closest(".res-pool");
    expect(card()?.textContent).toContain("使用量の更新なし");
    pool.usage_failed_at = now.toISOString();
    pool.usage_failure = "timeout";
    view.rerender(list(now));
    expect(card()?.textContent).toContain("タイムアウト");
    expect(card()?.textContent).toContain("使用量の取得に失敗");
    expect(card()?.textContent).toContain("最終取得");
    expect(card()?.textContent).toContain("89%");
    expect(card()?.textContent).not.toContain("に戻る");
    expect(card()?.textContent).not.toContain("節約を推奨");
    pool.paused_until = new Date(+now + 3600_000).toISOString();
    view.rerender(
      <AppView
        snapshot={snapshot}
        now={now}
        route="#/resources/agents/muse"
        agentDetail={agentDetail("muse")}
      />,
    );
    const detail = section(view.container, "枠");
    expect(detail?.textContent).toContain("一時停止中");
    expect(detail?.textContent).toContain("使用量の取得に失敗");
    expect(detail?.textContent).toContain("最終取得");
    expect(detail?.textContent).toContain("タイムアウト");
    expect(detail?.textContent).toContain("新しい作業を停止");
    pool.manual_paused_until = pool.paused_until;
    pool.usage_paused_until = new Date(+now + 1800_000).toISOString();
    view.rerender(list(now));
    expect(card()?.textContent).toContain("手動停止");
    expect(card()?.textContent).toContain("使用量による自動停止");
    expect(
      Array.from(card()?.querySelectorAll(".res-pool-note time") ?? [], (t) =>
        t.getAttribute("datetime"),
      ),
    ).toEqual([pool.manual_paused_until, pool.usage_paused_until]);
    view.rerender(list(new Date(+now + 1800_000)));
    expect(card()?.textContent).toContain("手動停止");
    expect(card()?.textContent).not.toContain("自動停止");
    view.rerender(list(new Date(+now + 3600_000)));
    expect(card()?.textContent).not.toContain("一時停止中");
    pool.manual_paused_until = null;
    pool.usage_paused_until = null;
    pool.paused_until = null;
    pool.usage = null;
    view.rerender(list(now));
    expect(card()?.textContent).toContain("取得履歴なし");
    pool.usage_failed_at = null;
    view.rerender(list(now));
    expect(card()?.textContent).not.toContain("タイムアウト");
    pool.usage_failed_at = now.toISOString();
    view.rerender(list(now));
    expect(card()?.querySelector('[role="meter"]')).toBeNull();
    expect(card()?.textContent).not.toContain("利用できます");
  });

  it("Muse: 節約を勧める枠は一覧と同じ期間・ブラウザのホスト・要件を満たさないグループ", () => {
    const { container } = render(
      <AppView
        snapshot={detailSnapshot}
        now={now}
        route="#/resources/agents/muse"
        agentDetail={agentDetail("muse")}
      />,
    );
    const pool = section(container, "枠");
    expect(pool?.textContent).toContain("Muse の契約枠");
    expect(pool?.textContent).toContain("節約を推奨");
    expect(pool?.textContent).toContain("7 日");
    expect(pool?.textContent).toContain("89%");
    expect(pool?.textContent).toContain("追加の枠");
    expect(pool?.textContent).toContain("22%");
    const fit = section(container, "対応ホスト");
    expect(fit?.textContent).toContain("要件を満たさないホスト 1");
    fireEvent.click(fit?.querySelector(".rd-bundle-btn") as HTMLButtonElement);
    expect(fit?.querySelector(".rd-row-unfit")?.textContent).toContain("cloud");
    expect(fit?.querySelector(".rd-row-unfit")?.textContent).toContain("reach:ssh");
    const setting = section(container, "設定");
    expect(setting?.textContent).toContain("ブラウザのホスト");
    expect(setting?.querySelector("a")?.getAttribute("href")).toBe("#/resources/hosts/mac-a");
    expect(section(container, "作業中")?.textContent).toContain("55分前から");
    expect(section(container, "作業中")?.textContent).toContain("51分前から");
    expect(section(container, "実行履歴")?.textContent).toContain("Muse が作業を始めました");
  });

  it("Muse の詳細は「7 日」と「追加の枠」の2本のメーターを出す", () => {
    const { container } = render(
      <AppView
        snapshot={detailSnapshot}
        now={now}
        route="#/resources/agents/muse"
        agentDetail={agentDetail("muse")}
      />,
    );
    const cards = container.querySelectorAll('section[aria-label="枠"]');
    expect(cards).toHaveLength(1);
    const meters = [...(cards[0]?.querySelectorAll('[role="meter"]') ?? [])];
    expect(meters.map((el) => el.getAttribute("aria-label"))).toEqual([
      "7 日の使用率",
      "追加の枠の使用率",
    ]);
    expect(meters.map((el) => el.getAttribute("aria-valuenow"))).toEqual(["89", "22"]);
  });

  it("Claude API の詳細は「API の枠」と「OpenRouter の枠」の2枚のカードを出す", () => {
    const provider = (id: string, name: string, pool_id: string, sort_order: number) => ({
      id,
      name,
      pool_id,
      enabled: true,
      sort_order,
      max_concurrency: 1,
      active: 0,
      model: null,
      key_host_count: 1,
      last_used_at: null,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    });
    const agents = (detailSnapshot.agents ?? []).map((a) =>
      a.id === "claude-api" ? { ...a, pool_id: null } : a,
    );
    const snapshot: ConsoleSnapshot = {
      ...detailSnapshot,
      agents,
      pools: [
        ...detailSnapshot.pools,
        {
          id: "openrouter-pool",
          capacity: null,
          paused_until: null,
          description: "OpenRouter の枠",
          active: 0,
          created_at: now.toISOString(),
          updated_at: now.toISOString(),
        },
      ],
      providers: [
        provider("anthropic", "Anthropic", "api-pool", 10),
        provider("openrouter", "OpenRouter", "openrouter-pool", 20),
      ],
    };
    const agent = agents.find((a) => a.id === "claude-api") as NonNullable<
      ConsoleSnapshot["agents"]
    >[number];
    const { container } = render(
      <AppView
        snapshot={snapshot}
        now={now}
        route="#/resources/agents/claude-api"
        agentDetail={{ ...agentDetail("claude-api"), agent }}
      />,
    );
    const cards = [...container.querySelectorAll('section[aria-label="枠"]')];
    expect(cards.map((el) => el.querySelector(".res-pool-name")?.textContent)).toEqual([
      "API の枠",
      "OpenRouter の枠",
    ]);
    for (const card of cards) {
      expect(card.textContent).toContain("利用できます");
      expect(card.querySelector('[role="meter"]')).toBeNull();
    }
  });

  it("枠の無いエージェントの詳細は枠のカードを出さない", () => {
    const agents = (detailSnapshot.agents ?? []).map((a) =>
      a.id === "claude-api" ? { ...a, pool_id: null } : a,
    );
    const agent = agents.find((a) => a.id === "claude-api") as NonNullable<
      ConsoleSnapshot["agents"]
    >[number];
    const { container } = render(
      <AppView
        snapshot={{ ...detailSnapshot, agents, providers: [] }}
        now={now}
        route="#/resources/agents/claude-api"
        agentDetail={{ ...agentDetail("claude-api"), agent }}
      />,
    );
    expect(container.querySelectorAll('section[aria-label="枠"]')).toHaveLength(0);
  });

  // ホスト詳細は Runner の状態を別途取得する。非同期の反映まで待ってから検査する。
  async function renderWithRunner(view: React.ReactElement) {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (String(input) !== "/api/runners") throw new Error("unexpected request");
      return Response.json({
        devices: ["mac-a", "mac-b"].map((host) => ({ host, state: "legacy" })),
      });
    });
    try {
      const result = render(view);
      await result.findByText("登録済み", { selector: ".chip" });
      return result;
    } finally {
      vi.unstubAllGlobals();
    }
  }

  it("mac-a: ラベル・設定・対応エージェントと作業中", async () => {
    const { container } = await renderWithRunner(
      <AppView
        snapshot={detailSnapshot}
        now={now}
        route="#/resources/hosts/mac-a"
        hostDetail={hostDetail("mac-a")}
      />,
    );
    const text = container.textContent ?? "";
    expect(container.querySelector(".rd-head-name")?.textContent).toBe("mac-a");
    expect(text).toContain("SSH リレー");
    expect(text).toContain("接続中");
    expect(text).toContain("作業中 1 / 2");
    const labels = section(container, "ラベル");
    expect(labels?.textContent).toContain("報告 3分前");
    expect(labels?.textContent).toContain("os:macos");
    expect(labels?.textContent).toContain("tool:unity");
    expect(labels?.textContent).toContain("reach:ssh");
    const setting = section(container, "設定");
    expect(setting?.textContent).toContain("同時実行数");
    expect(setting?.textContent).toContain("同一プロジェクトの同時実行を禁止");
    expect(setting?.textContent).toContain("はい");
    const fit = section(container, "対応エージェント");
    expect(fit?.textContent).toContain("作業中 1");
    expect(fit?.textContent).toContain("Claude");
    expect(fit?.textContent).toContain("Muse");
    expect(fit?.textContent).toContain("要件を満たさないエージェント 1");
    fireEvent.click(fit?.querySelector(".rd-bundle-btn") as HTMLButtonElement);
    expect(fit?.querySelector(".rd-row-unfit")?.textContent).toContain("Claude API");
    expect(fit?.querySelector(".rd-row-unfit")?.textContent).toContain("key:anthropic-api");
    expect(section(container, "作業中")?.textContent).toContain("確認事項画面");
  });

  it("mac-b の要件を満たさないエージェントを示す", async () => {
    const { container } = await renderWithRunner(
      <AppView
        snapshot={detailSnapshot}
        now={now}
        route="#/resources/hosts/mac-b"
        hostDetail={hostDetail("mac-b")}
      />,
    );
    expect(section(container, "ラベル")?.textContent).toContain("報告 5分前");
    expect(section(container, "ラベル")?.textContent).toContain("tool:xcode");
    expect(section(container, "ラベル")?.textContent).toContain("tool:unreal");
    expect(section(container, "設定")?.textContent).toContain("いいえ");
    const fit = section(container, "対応エージェント");
    expect(fit?.textContent).toContain("要件を満たさないエージェント 1");
    fireEvent.click(fit?.querySelector(".rd-bundle-btn") as HTMLButtonElement);
    const rows = [...(fit?.querySelectorAll(".rd-row-unfit") ?? [])].map((el) => el.textContent);
    expect(rows[0]).toContain("Claude API");
    const work = section(container, "作業中");
    expect((work?.textContent ?? "").indexOf("SkyRacer：左腕")).toBeLessThan(
      (work?.textContent ?? "").indexOf("Console："),
    );
  });

  it("cloud: コンテナ・接続チップなし・上限なし・組めるのは Claude だけ", () => {
    const { container } = render(
      <AppView
        snapshot={detailSnapshot}
        now={now}
        route="#/resources/hosts/cloud"
        hostDetail={hostDetail("cloud")}
      />,
    );
    const head = container.querySelector(".rd-head");
    expect(head?.textContent).toContain("コンテナ");
    expect(head?.textContent).not.toContain("接続中");
    expect(head?.textContent).not.toContain("切断");
    expect(head?.textContent).toContain("作業中 0");
    expect(head?.textContent).not.toContain("上限なし");
    expect(section(container, "ラベル")?.textContent).toContain("報告 26分前");
    expect(section(container, "ラベル")?.textContent).toContain("os:linux");
    expect(section(container, "設定")?.textContent).toContain("上限なし");
    const fit = section(container, "対応エージェント");
    expect(fit?.textContent).toContain("Claude");
    expect(fit?.textContent).toContain("要件を満たさないエージェント 2");
    fireEvent.click(fit?.querySelector(".rd-bundle-btn") as HTMLButtonElement);
    const rows = [...(fit?.querySelectorAll(".rd-row-unfit") ?? [])].map((el) => el.textContent);
    expect(rows[1]).toContain("Muse");
    expect(rows[1]).toContain("reach:ssh");
    expect(section(container, "作業中")?.textContent).toContain("実行中のタスクはありません");
    // 台の経過の説明はタスク名だけ
    expect(section(container, "実行履歴")?.textContent).toContain("Claude API が作業を終えました");
    expect(section(container, "実行履歴")?.textContent).not.toContain("終わった作業 ·");
  });

  it("「…」の設定: 上限なしでは数を出す項目自体が無く、上限ありでは − / + が出る", () => {
    render(
      <AppView
        snapshot={detailSnapshot}
        now={now}
        route="#/resources/agents/claude"
        agentDetail={agentDetail("claude")}
      />,
    );
    fireEvent.click(screen.getByLabelText("Claude の設定"));
    expect(screen.getByLabelText("Claude を有効にする")).toBeTruthy();
    expect(screen.queryByText("同時実行数")).toBeNull();
  });

  it("「…」の設定: 上限ありのエージェントとホストは数を変えられる", async () => {
    await renderWithRunner(
      <AppView
        snapshot={detailSnapshot}
        now={now}
        route="#/resources/hosts/mac-a"
        hostDetail={hostDetail("mac-a")}
      />,
    );
    fireEvent.click(screen.getByLabelText("mac-a の設定"));
    expect(screen.getByLabelText("mac-a を有効にする")).toBeTruthy();
    const menu = screen.getByRole("dialog", { name: "mac-a の設定" });
    expect(menu.textContent).toContain("同時実行数");
    expect(screen.getByLabelText("減らす")).toBeTruthy();
    expect(screen.getByLabelText("増やす")).toBeTruthy();
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "mac-a の設定" })).toBeNull();
  });

  it("Claude のカードも、セカンダリの順位と連動して動く", async () => {
    const snapshot = structuredClone(resourcesSnapshot);
    const claude = snapshot.agents?.find((a) => a.kind === "claude");
    const pool = snapshot.pools.find((p) => p.id === claude?.pool_id);
    if (!claude || !pool) throw new Error("Claude の契約がありません");
    const order = ["muse", "antigravity", "claude-api", "codex", "claude"];
    for (const kind of ["codex", "antigravity"] as const) {
      const pool_id = `${kind}-pool`;
      snapshot.agents?.push({
        ...claude,
        id: kind,
        kind,
        name: kind === "codex" ? "Codex" : "Antigravity",
        pool_id,
      });
      snapshot.pools.push({ ...pool, id: pool_id, description: kind });
    }
    for (const agent of snapshot.agents ?? []) {
      agent.sort_order = order.indexOf(agent.kind) * 10;
      agent.is_primary = agent.kind === "muse";
    }
    const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetch);
    try {
      const { container } = render(<AppView snapshot={snapshot} now={now} route="#/resources" />);
      const workers = () =>
        Array.from(container.querySelectorAll("[data-agent]"), (e) => e.getAttribute("data-agent"));
      expect(workers()).toEqual(["muse", "antigravity", "claude-api", "codex", "claude"]);
      fireEvent.click(screen.getByLabelText("Claude の設定"));
      const menu = screen.getByRole("dialog", { name: "Claude の設定" });
      expect(menu.textContent).toContain("上から 4 番目");
      await act(async () => {
        fireEvent.click(screen.getByLabelText("優先順位を上げる"));
      });
      expect(menu.textContent).toContain("上から 3 番目");
      expect(workers()).toEqual(["muse", "antigravity", "claude-api", "claude", "codex"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("一覧でプライマリを切り替え、保存に失敗したら今の担当を保つ", async () => {
    const snapshot = structuredClone(detailSnapshot);
    for (const a of snapshot.agents ?? []) a.is_primary = a.kind === "muse";
    const fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true }) });
    vi.stubGlobal("fetch", fetch);
    try {
      const { container } = render(<AppView snapshot={snapshot} now={now} route="#/resources" />);
      const primary = () =>
        container.querySelector(".res-name .chip-blue")?.parentElement?.querySelector("a")
          ?.textContent;
      expect(primary()).toBe("Muse");
      const choose = async () => {
        fireEvent.click(screen.getByLabelText("Claude の設定"));
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "プライマリにする" }));
        });
      };
      await choose();
      expect(primary()).toBe("Muse");
      await choose();
      expect(primary()).toBe("Claude");
      expect(fetch).toHaveBeenCalledWith(
        "/api/agents/claude/settings",
        expect.objectContaining({ body: JSON.stringify({ is_primary: true }) }),
      );
      expect(container.querySelectorAll(".res-name .chip-blue")).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("エージェント詳細の「…」で優先順位を下げると隣と入れ替えて保存し、位置がすぐ変わる", async () => {
    const sent: { url: string; body: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { body?: string }) => {
        sent.push({ url, body: init?.body ?? "" });
        return { ok: true, json: async () => ({ ok: true }) };
      }),
    );
    try {
      render(
        <AppView
          snapshot={detailSnapshot}
          now={now}
          route="#/resources/agents/claude"
          agentDetail={agentDetail("claude")}
        />,
      );
      fireEvent.click(screen.getByLabelText("Claude の設定"));
      const menu = document.body.querySelector(".exec-menu");
      expect(menu?.textContent).toContain("優先順位");
      expect(menu?.textContent).toContain("上から 1 番目");
      expect(
        (document.body.querySelector('button[aria-label="優先順位を上げる"]') as HTMLButtonElement)
          .disabled,
      ).toBe(true);
      fireEvent.click(
        document.body.querySelector('button[aria-label="優先順位を下げる"]') as HTMLElement,
      );
      await act(async () => {});
      expect(sent[0]?.url).toBe("/api/agents/reorder");
      expect(JSON.parse(sent[0]?.body ?? "{}")).toEqual({
        ids: ["claude-api", "claude", "muse"],
      });
      expect(document.body.querySelector(".exec-menu")?.textContent).toContain("上から 2 番目");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ホスト詳細の「…」で優先順位を上げると隣と入れ替えて保存し、保存できなければ戻して知らせる", async () => {
    const sent: { url: string; body: string }[] = [];
    let fail = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { body?: string }) => {
        if (url === "/api/runners")
          return Response.json({ devices: [{ host: "mac-b", state: "uninstalled" }] });
        sent.push({ url, body: init?.body ?? "" });
        return fail
          ? { ok: false, json: async () => ({ ok: false }) }
          : { ok: true, json: async () => ({ ok: true }) };
      }),
    );
    const toasts: string[] = [];
    const onToast = (e: Event) => toasts.push((e as CustomEvent<{ text: string }>).detail.text);
    window.addEventListener("qt-toast", onToast);
    try {
      render(
        <AppView
          snapshot={detailSnapshot}
          now={now}
          route="#/resources/hosts/mac-b"
          hostDetail={hostDetail("mac-b")}
        />,
      );
      fireEvent.click(screen.getByLabelText("mac-b の設定"));
      expect(document.body.querySelector(".exec-menu")?.textContent).toContain("上から 2 番目");
      fireEvent.click(
        document.body.querySelector('button[aria-label="優先順位を上げる"]') as HTMLElement,
      );
      await act(async () => {});
      expect(sent[0]?.url).toBe("/api/hosts/reorder");
      expect(JSON.parse(sent[0]?.body ?? "{}")).toEqual({
        ids: ["mac-b", "mac-a", "win-a", "cloud"],
      });
      expect(document.body.querySelector(".exec-menu")?.textContent).toContain("上から 1 番目");
      // 保存に失敗したら元の位置に戻り、トーストが出る
      fail = true;
      fireEvent.click(
        document.body.querySelector('button[aria-label="優先順位を下げる"]') as HTMLElement,
      );
      await act(async () => {});
      expect(document.body.querySelector(".exec-menu")?.textContent).toContain("上から 1 番目");
      expect(toasts).toContain("優先順位を保存できませんでした");
    } finally {
      window.removeEventListener("qt-toast", onToast);
      vi.unstubAllGlobals();
    }
  });

  it("詳細を直接開いても出て、中央の見出しはリソース、ナビが光る", async () => {
    const { container } = render(
      <AppView snapshot={detailSnapshot} now={now} route="#/resources/agents/muse" />,
    );
    expect(container.querySelector(".rd-head-name")?.textContent).toBe("Muse");
    expect(container.querySelector(".screen-title")?.textContent).toBe("リソース");
    expect(container.querySelector(".nav-item-resources")?.classList.contains("is-active")).toBe(
      true,
    );
    const host = await renderWithRunner(
      <AppView snapshot={detailSnapshot} now={now} route="#/resources/hosts/mac-b" />,
    );
    expect(host.container.querySelector(".rd-head-name")?.textContent).toBe("mac-b");
  });

  it("スマホ390pxとダーク: 狭い幅の組みと色トークンで出す (CSS)", async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const css = await readFile(join(here, "../src/styles.css"), "utf8");
    expect(css).toContain(".page-inner.rd-inner");
    expect(css).toContain("max-width: 816px");
    const phone = css.slice(css.indexOf("@media (max-width: 480px) {\n  .rd-head"));
    expect(phone).toContain(".rd-kv");
    expect(phone).toContain("118px");
    // 「…」はスマホで下から出るシートになる (既存の exec-menu)
    expect(css).toContain(".exec-menu");
    const mobile = css.slice(
      css.indexOf("@media (max-width: 767px) {\n  .res-agent:has(.res-count)"),
    );
    expect(mobile).toContain(".res-agent .res-count {");
    expect(mobile).toContain("grid-area: 2 / 2 / 3 / -1");
    // 詳細の色はトークン経由なのでダークでも同じ部品で出る
    const dark = css.slice(
      css.indexOf("@media (prefers-color-scheme: dark)"),
      css.indexOf(".status-circle"),
    );
    expect(dark).toContain("--card:");
    const rd = css.slice(
      css.indexOf(".rd-head {"),
      css.indexOf(".res-head {", css.indexOf(".rd-head {")),
    );
    expect(rd).toContain("background: var(--card)");
    expect(rd.match(/#[0-9a-fA-F]{3,8}\b/g) ?? []).toEqual([]);
    const { container } = await renderWithRunner(
      <AppView
        snapshot={detailSnapshot}
        now={now}
        route="#/resources/hosts/mac-a"
        hostDetail={hostDetail("mac-a")}
      />,
    );
    expect(container.querySelector(".rd-head-name")?.textContent).toBe("mac-a");
    expect(section(container, "ラベル")?.textContent).toContain("報告 3分前");
  });
});

describe("スマホの直し (390px) と Enter の扱い", () => {
  it("titleNumber は題名の先頭の番号だけを取り、無ければ null", () => {
    expect(titleNumber("FIX-42：サイドバーを出す")).toBe("FIX-42");
    expect(titleNumber("#198：直す")).toBe("#198");
    expect(titleNumber("ただの題名")).toBeNull();
    expect(titleNumber("tsk_0123456789abcdef")).toBeNull();
    expect(titleNumber("下準備：FIX-42 の話")).toBeNull();
  });

  it("Enter は変換中は無視、粗いポインタでは改行、細かいポインタでは送信", () => {
    expect(enterKeyAction({ key: "Enter", shiftKey: false, isComposing: true }, true)).toBe(
      "ignore",
    );
    expect(enterKeyAction({ key: "Enter", shiftKey: false, keyCode: 229 }, true)).toBe("ignore");
    expect(enterKeyAction({ key: "Enter", shiftKey: false }, false)).toBe("newline");
    expect(enterKeyAction({ key: "Enter", shiftKey: false }, true)).toBe("send");
    expect(enterKeyAction({ key: "Enter", shiftKey: true }, true)).toBe("newline");
  });

  it("指の端末では文字を選べず長押しの吹き出しも出ないが、入力欄は選べる (CSS)", async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const css = await readFile(join(here, "../src/styles.css"), "utf8");
    const start = css.indexOf("@media (pointer: coarse)");
    expect(start).toBeGreaterThan(0);
    const block = css.slice(start, css.indexOf("}", css.indexOf("[contenteditable]", start)) + 1);
    expect(block).toContain("user-select: none");
    expect(block).toContain("-webkit-user-select: none");
    expect(block).toContain("-webkit-touch-callout: none");
    // 入力欄は選択と編集を保つ
    expect(block).toContain("textarea");
    expect(block).toContain("[contenteditable]");
    expect(block).toContain("user-select: text");
    expect(block).toContain("-webkit-touch-callout: default");
    // 粗いポインタの外では選べるままにする
    expect(css.slice(0, start)).not.toContain("user-select: none");
  });

  it("ホストのグリッドは2段でスマホは1段、題名は1行で省略される", async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const css = await readFile(join(here, "../src/styles.css"), "utf8");
    expect(css).toContain(".res-host-grid");
    expect(css).toContain("grid-template-columns: repeat(2, minmax(0, 1fr))");
    const nameBlock = css.slice(css.indexOf(".exec-name {"), css.indexOf(".exec-name {") + 200);
    expect(nameBlock).toContain("text-overflow: ellipsis");
  });

  const replyWithLease = {
    kind: "reply",
    id: "cor_0123456789abcdef",
    text: "作業を始めました",
    created_at: now.toISOString(),
    in_reply_to: null,
    turn_id: "t1",
  } as const;

  it("タスク詳細: 番号が無い題名ではチップを出さず、tsk_ の ID も出ない", () => {
    const taskFixture = {
      id: "tsk_0123456789abcdef",
      project_id: "demo",
      parent_id: null,
      title: "シナリオの直し",
      status: "in_progress",
      notes: "",
      data: {},
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    };
    const detail = { task: taskFixture, leases: [], artifacts: [], events: [] };
    const first = render(<TaskDetailView detail={detail} snapshot={snapshot} now={now} />);
    expect(first.container.querySelector(".mono-chip")).toBeNull();
    expect(first.container.querySelector(".breadcrumb")?.textContent).toContain("シナリオの直し");
    expect(first.container.querySelector(".breadcrumb")?.textContent).not.toContain("tsk_");
    const numbered = {
      ...detail,
      task: { ...taskFixture, title: "FIX-42：サイドバーを出す" },
    };
    const second = render(<TaskDetailView detail={numbered} snapshot={snapshot} now={now} />);
    expect(second.container.querySelector(".mono-chip")?.textContent).toBe("FIX-42");
    expect(second.container.querySelector(".breadcrumb")?.textContent).toContain("FIX-42");
  });
});
describe("右クリックと長押しのメニュー (CN-27, FIX-53)", () => {
  const menuLabels = (container: HTMLElement) =>
    Array.from(container.querySelectorAll("[data-ctx-item]")).map((b) => b.textContent);

  it("キーボード (Shift+F10) で開けて Esc で閉じる", () => {
    const { container } = render(<AppView snapshot={snapshot} now={now} />);
    const target = container.querySelector('[data-nav="project"]') as HTMLElement;
    fireEvent.keyDown(target, { key: "F10", shiftKey: true });
    expect(container.querySelector('[role="menu"]')).not.toBeNull();
    const menu = container.querySelector('[role="menu"]') as HTMLElement;
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(container.querySelector('[role="menu"]')).toBeNull();
  });

  it("長押しでメニューを開いた後に指を離した click は、行のリンクへ渡さない", () => {
    const original = window.matchMedia;
    window.matchMedia = ((q: string) => ({
      matches: q.includes("coarse"),
      media: q,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    vi.useFakeTimers();
    try {
      const { container } = render(<AppView snapshot={snapshot} now={now} />);
      const target = container.querySelector('[data-nav="project"]') as HTMLElement;
      fireEvent.pointerDown(target, { pointerType: "touch" });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      fireEvent.pointerUp(target, { pointerType: "touch" });
      expect(fireEvent.click(target)).toBe(false);
      fireEvent.pointerDown(target, { pointerType: "touch" });
      fireEvent.pointerUp(target, { pointerType: "touch" });
      expect(fireEvent.click(target)).toBe(true);
    } finally {
      vi.useRealTimers();
      window.matchMedia = original;
    }
  });
  it("長押しで開いた後に指を離した click が、指の下に開いたメニューの項目へ届いても動かさない", () => {
    const original = window.matchMedia;
    window.matchMedia = ((q: string) => ({
      matches: q.includes("coarse"),
      media: q,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    vi.useFakeTimers();
    try {
      const { container } = render(<AppView snapshot={snapshot} now={now} />);
      const target = container.querySelector('[data-nav="project"]') as HTMLElement;
      fireEvent.pointerDown(target, { pointerType: "touch" });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      const item = container.querySelector(".ctx-sheet [data-ctx-item]") as HTMLElement;
      fireEvent.pointerUp(target, { pointerType: "touch" });
      fireEvent.click(item);
      expect(container.querySelector(".ctx-sheet")).not.toBeNull();
    } finally {
      vi.useRealTimers();
      window.matchMedia = original;
    }
  });
  it("下から出るメニューの幕は、押した瞬間ではなく click で閉じる", () => {
    const original = window.matchMedia;
    window.matchMedia = ((q: string) => ({
      matches: q.includes("coarse"),
      media: q,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    vi.useFakeTimers();
    try {
      const { container } = render(<AppView snapshot={snapshot} now={now} />);
      const target = container.querySelector('[data-nav="project"]') as HTMLElement;
      fireEvent.pointerDown(target, { pointerType: "touch" });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      fireEvent.pointerUp(target, { pointerType: "touch" });
      const backdrop = container.querySelector("[data-ctx-backdrop]") as HTMLElement;
      fireEvent.pointerDown(backdrop, { pointerType: "touch" });
      expect(container.querySelector(".ctx-sheet")).not.toBeNull();
      fireEvent.click(backdrop);
      expect(container.querySelector(".ctx-sheet")).toBeNull();
    } finally {
      vi.useRealTimers();
      window.matchMedia = original;
    }
  });
  it("長押し (500ms) で下から出るメニューが開く", () => {
    const original = window.matchMedia;
    window.matchMedia = ((q: string) => ({
      matches: q.includes("coarse"),
      media: q,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    vi.useFakeTimers();
    try {
      const { container } = render(<AppView snapshot={snapshot} now={now} />);
      fireEvent.pointerDown(container.querySelector('[data-nav="project"]') as HTMLElement, {
        pointerType: "touch",
      });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(container.querySelector(".ctx-sheet")).not.toBeNull();
      expect(container.querySelector(".ctx-excerpt")?.textContent).toContain("Demo");
    } finally {
      vi.useRealTimers();
      window.matchMedia = original;
    }
  });

  it("プロジェクトと台の右クリックで正しい項目が出る", () => {
    const { container } = render(<AppView snapshot={snapshot} now={now} />);
    fireEvent.contextMenu(container.querySelector('[data-nav="project"]') as HTMLElement);
    // FIX-58: 先頭に「名前と目印を変える」が来る
    expect(menuLabels(container)).toEqual([
      "名前と目印を変える",
      "GitHub で開く",
      "名前をコピー",
      "リンクをコピー",
      "一覧から隠す",
    ]);
    const resources = render(
      <AppView snapshot={resourcesSnapshot} now={now} route="#/resources" />,
    );
    fireEvent.contextMenu(resources.container.querySelector('[data-host="mac-b"]') as HTMLElement);
    expect(menuLabels(resources.container)).toEqual([
      "詳細を開く",
      "名前をコピー",
      "作業中のタスクを開く",
    ]);
  });
});

describe("判断のカード (CN-29, FIX-55)", () => {
  it("content と選択肢の分け方が正しい", () => {
    // 問いは文で切らず、改行までの全文。改行の後ろが説明の欄
    expect(
      parseDecisionContent("森の庭：デプロイしてよいですか。\nHub と Console の両方です"),
    ).toEqual({
      projectName: "森の庭",
      question: "デプロイしてよいですか。",
      supplement: "Hub と Console の両方です",
    });
    // 問いが2文でも全文が見出しになり、2文目が説明へ回らない
    expect(
      parseDecisionContent(
        "森の庭：攻撃 +1 が、一度も掛かっていません。直しますか\n実在しないカード名を見ていたため。直すと全ランで +1 になります。",
      ),
    ).toEqual({
      projectName: "森の庭",
      question: "攻撃 +1 が、一度も掛かっていません。直しますか",
      supplement: "実在しないカード名を見ていたため。直すと全ランで +1 になります。",
    });
    // 改行が無ければ全文が問い (説明を文で切り分けない)
    expect(parseDecisionContent("進めてよいですか。理由は下の通りです")).toEqual({
      projectName: null,
      question: "進めてよいですか。理由は下の通りです",
      supplement: null,
    });
    expect(parseDecisionContent("https://example.com/a.html を出してよいですか")).toEqual({
      projectName: null,
      question: "https://example.com/a.html を出してよいですか",
      supplement: null,
    });
    // 入口のカードの1行などは今まで通り最初の文だけ (URL の中の点では切らない)
    expect(
      decisionTitle(
        "Console の手本（https://claude.ai/artifact/Ab12?x=1 、9 枚）で実装に入ってよいですか。詳しくは下の通り",
      ),
    ).toBe(
      "Console の手本（https://claude.ai/artifact/Ab12?x=1 、9 枚）で実装に入ってよいですか。",
    );
    expect(decisionTitle("森の庭：攻撃 +1 が掛かっていません。直しますか\n説明です")).toBe(
      "攻撃 +1 が掛かっていません。",
    );
    expect(parseDecisionOption("デプロイする（おすすめ）")).toEqual({
      label: "デプロイする",
      text: "デプロイする",
      recommended: true,
    });
    expect(parseDecisionOption("まだしない")).toEqual({
      label: "まだしない",
      text: "まだしない",
      recommended: false,
    });
  });
});

describe("プロジェクトの目印と表示名 (FIX-58)", () => {
  const snap58: ConsoleSnapshot = {
    ...snapshot,
    projects: [
      {
        id: "proj-a",
        name: "proj-a",
        repo: "sample-team/proj-a",
        config: {},
        status: "active",
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
        emoji: "🧪",
        display_name: "粒子培養",
      },
      {
        id: "proj-b",
        name: "ベータ",
        repo: null,
        config: {},
        status: "active",
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
        emoji: null,
        display_name: null,
      },
    ],
  };

  it("左の一覧は絵文字と表示名で出し、無ければ色の四角と名前で出す", () => {
    const { container } = render(<AppView snapshot={snap58} now={now} />);
    const items = [...container.querySelectorAll('[data-nav="project"]')];
    const a = items.find((el) => el.getAttribute("href") === "#/projects/proj-a");
    expect(a?.textContent).toContain("🧪");
    expect(a?.textContent).toContain("粒子培養");
    expect(a?.textContent).not.toContain("proj-a");
    const b = items.find((el) => el.getAttribute("href") === "#/projects/proj-b");
    expect(b?.textContent).toContain("ベータ");
    expect(b?.querySelector(".proj-swatch")).not.toBeNull();
  });

  it("プロジェクトの画面の見出しは表示名で、鉛筆から変える画面が開く", () => {
    const { container } = render(<AppView snapshot={snap58} now={now} route="#/projects/proj-a" />);
    expect(container.querySelector(".project-head .task-title")?.textContent).toBe("粒子培養");
    fireEvent.click(container.querySelector("[data-project-label-open]") as HTMLElement);
    const dialog = document.querySelector(".project-label-dialog");
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("id proj-a");
    expect(dialog?.textContent).toContain("sample-team/proj-a");
    const nameInput = dialog?.querySelector("[data-project-label-name]") as HTMLInputElement;
    expect(nameInput.value).toBe("粒子培養");
    expect(document.activeElement).toBe(nameInput);
    expect(dialog?.getAttribute("aria-labelledby")).toBe(dialog?.querySelector(".pl-title")?.id);
    fireEvent.keyDown(nameInput, { key: "Escape" });
    expect(document.querySelector(".project-label-dialog")).toBeNull();
    // 絵文字の候補は24個、選ばれているものに selected が付く
    const options = [...(dialog?.querySelectorAll("[data-emoji-option]") ?? [])];
    expect(options).toHaveLength(24);
    expect(
      options.find((el) => el.getAttribute("data-emoji-option") === "🧪")?.className,
    ).toContain("selected");
  });

  it("保存の成功を待って閉じ、失敗時は名前と目印を残して再送する", async () => {
    let fail!: () => void;
    const onSave = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            fail = () => reject(new Error("通信エラー"));
          }),
      )
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true });
    const { container } = render(
      <AppView snapshot={snap58} now={now} route="#/projects/proj-a" onSaveProjectLabel={onSave} />,
    );
    fireEvent.click(container.querySelector("[data-project-label-open]") as HTMLElement);
    const dialog = () => document.querySelector(".project-label-dialog") as HTMLElement;
    const nameInput = dialog().querySelector("[data-project-label-name]") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "新しい名前" } });
    fireEvent.click(dialog().querySelector('[data-emoji-option="🌱"]') as HTMLElement);
    const save = dialog().querySelector("[data-project-label-save]") as HTMLButtonElement;
    fireEvent.keyDown(nameInput, { key: "Enter", isComposing: true });
    fireEvent.keyDown(nameInput, { key: "Escape", keyCode: 229 });
    expect(onSave).not.toHaveBeenCalled();
    expect(dialog()).toBeTruthy();
    fireEvent.click(save);
    fireEvent.click(save);
    expect(save.disabled).toBe(true);
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith("proj-a", { display_name: "新しい名前", emoji: "🌱" });
    expect(container.querySelector(".ctx-toast")).toBeNull();
    await act(async () => fail());
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("通信エラー");
    expect(nameInput.value).toBe("新しい名前");
    expect(dialog().querySelector('[aria-checked="true"]')?.textContent).toBe("🌱");
    await act(async () => {
      fireEvent.click(save);
    });
    expect(dialog().textContent).toContain("プロジェクトが見つかりません");
    await act(async () => {
      fireEvent.keyDown(nameInput, { key: "Enter" });
    });
    expect(onSave).toHaveBeenCalledTimes(3);
    expect(dialog()).toBeNull();
    expect(container.querySelector(".ctx-toast")?.textContent).toContain("保存しました");
  });

  it("サイドバーの中でメニューにフォーカスし、Esc はメニューだけを閉じる", async () => {
    const onSidebarOpenChange = vi.fn();
    render(
      <AppView snapshot={snap58} now={now} sidebarOpen onSidebarOpenChange={onSidebarOpenChange} />,
    );
    const sheet = document.querySelector(".sidebar-sheet") as HTMLElement;
    const trigger = sheet.querySelector(
      '[data-project-row="proj-a"] .nav-more',
    ) as HTMLButtonElement;
    fireEvent.click(trigger);
    const item = await screen.findByRole("menuitem", { name: "名前と目印を変える" });
    expect(sheet.contains(item)).toBe(true);
    expect(document.activeElement).toBe(item);
    fireEvent.keyDown(item, { key: "Escape" });
    expect(onSidebarOpenChange).not.toHaveBeenCalled();
    expect(sheet.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("右クリックのメニューの先頭からも変える画面が開く", () => {
    const { container } = render(<AppView snapshot={snap58} now={now} />);
    fireEvent.contextMenu(container.querySelector('[data-nav="project"]') as HTMLElement);
    const item = [...container.querySelectorAll("[data-ctx-item]")].find((el) =>
      el.textContent.includes("名前と目印を変える"),
    ) as HTMLElement;
    expect(item).toBeDefined();
    fireEvent.click(item);
    expect(document.querySelector(".project-label-dialog")).not.toBeNull();
  });

  it("任意の絵文字は1つだけ入り、目印を外すと空になる", () => {
    const { container } = render(<AppView snapshot={snap58} now={now} route="#/projects/proj-b" />);
    fireEvent.click(container.querySelector("[data-project-label-open]") as HTMLElement);
    const dialog = () => document.querySelector(".project-label-dialog") as HTMLElement;
    const custom = dialog().querySelector("[data-project-label-custom]") as HTMLInputElement;
    fireEvent.change(custom, { target: { value: "🦊🦊" } });
    expect(custom.value).toBe("🦊");
    expect(dialog().querySelector(".pl-head")?.textContent).toContain("🦊");
    const clear = [...dialog().querySelectorAll("button")].find((el) =>
      el.textContent.includes("目印を外す"),
    ) as HTMLElement;
    fireEvent.click(clear);
    expect(dialog().querySelector(".pl-head")?.textContent).not.toContain("🦊");
    expect(custom.value).toBe("");
  });
});

describe("デザインシステム (トークン)", () => {
  const cssPath = join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css");
  const noComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
  // トークン定義は :root { ... } の中だけ (ライト/ダーク/動きの3か所)
  const outsideTokens = (css: string) => noComments(css).replace(/:root\s*\{[^}]*\}/g, "");

  it("色リテラルはトークン定義の外に無い", async () => {
    const rest = outsideTokens(await readFile(cssPath, "utf8"));
    expect(rest.match(/#[0-9a-fA-F]{3,8}\b/g) ?? []).toEqual([]);
    expect(rest.match(/rgba?\([^)]*\)/g) ?? []).toEqual([]);
  });

  it("尺度プロパティはトークン参照で書く (0 と相対値の例外を除く)", async () => {
    const rest = outsideTokens(await readFile(cssPath, "utf8"));
    const bad: string[] = [];
    for (const m of rest.matchAll(
      /(font-size|line-height|font-weight|border-radius|gap|z-index): ([^;]+);/g,
    )) {
      const [, prop, value] = m as unknown as [string, string, string];
      if (value.includes("var(--")) continue;
      if (prop === "z-index" && value === "0") continue;
      if (prop === "line-height" && value === "1") continue;
      if (prop === "border-radius" && value === "0") continue;
      // 親に対する相対サイズ (markdown のコード) は段に当てない
      if (prop === "font-size" && value.endsWith("em")) continue;
      bad.push(`${prop}: ${value}`);
    }
    expect(bad).toEqual([]);
  });

  it("プロジェクトの目印の色はライト側トークンと一致する", async () => {
    const css = noComments(await readFile(cssPath, "utf8"));
    const lightRoot = css.slice(
      css.indexOf(":root {"),
      css.indexOf("@media (prefers-color-scheme: dark)"),
    );
    const token = (name: string) =>
      new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`).exec(lightRoot)?.[1]?.toLowerCase();
    const view = await readFile(
      join(dirname(fileURLToPath(import.meta.url)), "../src/project-mark.tsx"),
      "utf8",
    );
    const palette = /PROJECT_COLORS = \[([^\]]+)\]/.exec(view)?.[1] ?? "";
    const colors = [...palette.matchAll(/#[0-9a-fA-F]{6}/g)].map((m) => m[0].toLowerCase());
    expect(colors).toEqual([
      token("--accent"),
      token("--green"),
      token("--amber"),
      token("--red"),
      token("--violet"),
    ]);
    const fallback = /PROJECT_COLORS\[h % PROJECT_COLORS\.length\] \?\? "(#[0-9a-fA-F]{6})"/
      .exec(view)?.[1]
      ?.toLowerCase();
    expect(fallback).toBe(token("--muted"));
  });
});

describe("動き (CN-28, FIX-54)", () => {
  const cssPath = join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css");

  it("prefers-reduced-motion では transform の動きが無く、回転と明滅が止まる", async () => {
    const css = await readFile(cssPath, "utf8");
    // CN-28 の block はファイル末尾にある (前の skeleton 用の block と取り違えない)
    const start = css.lastIndexOf("@media (prefers-reduced-motion: reduce)");
    expect(start).toBeGreaterThan(0);
    const block = css.slice(start);
    // 位置と大きさの動きは透明度だけ (qt-fade-in) に置き換わる
    expect(block).toContain("animation: qt-fade-in var(--dur-100)");
    expect(block).not.toContain("qt-sheet-up");
    expect(block).not.toContain("qt-menu-in");
    // 回るアイコンのアニメーションは止まる
    expect(block).toContain(".spin");
    expect(block).toContain("animation: none");
    // 押したときの縮小も止まる
    expect(block).toContain("scale: none");
  });

  it("シートは閉じる動き (data-state=closed) も持ち、開閉とも滑る", async () => {
    const css = await readFile(cssPath, "utf8");
    // 退場が無いと Radix が即座にアンマウントして消え方が瞬時になる
    expect(css).toContain('.sidebar-sheet[data-state="closed"]');
    expect(css).toContain('.panel-sheet[data-state="closed"]');
    expect(css).toContain('.sheet-overlay[data-state="closed"]');
    expect(css).toContain("qt-sheet-left-out var(--dur-200)");
    expect(css).toContain("qt-sheet-right-out var(--dur-200)");
    expect(css).toContain("@keyframes qt-sheet-left-out");
    expect(css).toContain("@keyframes qt-sheet-right-out");
  });

  it("画面と項目の入場は浮かせず透明度だけ (translate / scale を無効)", async () => {
    const css = await readFile(cssPath, "utf8");
    for (const name of ["qt-screen-in", "qt-item-in", "qt-card-in"]) {
      const start = css.indexOf(`@keyframes ${name}`);
      expect(start, `${name} がある`).toBeGreaterThan(0);
      const block = css.slice(start, css.indexOf("}", start));
      expect(block).toContain("opacity: 0");
      expect(block).not.toContain("translate");
      expect(block).not.toContain("scale");
    }
  });

  it("動きの値が正典どおり入っている", async () => {
    const css = await readFile(cssPath, "utf8");
    expect(css).toContain("cubic-bezier(0.2, 0.8, 0.2, 1)");
    expect(css).toContain("cubic-bezier(0.4, 0, 1, 1)");
    expect(css).toContain(
      "@media (prefers-color-scheme: dark) and (prefers-reduced-motion: no-preference)",
    );
    // 全文は grid-template-rows 0fr→1fr で開く
    expect(css).toContain("grid-template-rows: 0fr");
    expect(css).toContain("grid-template-rows: 1fr");
    expect(css).toContain(".notes-fold");
    // 回るアイコンは1回転1秒
    expect(css).toContain("animation: spin 1s linear infinite");
  });
});

describe("FIX-61", () => {
  const flip = (seq: number, state: string, leaseId = "lse_0123456789abcdef") => ({
    seq,
    task_id: null,
    lease_id: leaseId,
    type: "worker.status",
    agent_id: "mac-a",
    host_id: "mac-a",
    task_title: null,
    payload: { state },
    created_at: new Date(now.getTime() - seq * 60_000).toISOString(),
  });

  it("groupTimelineEvents は同じ lease の worker.status が3件以上続いたらまとめる", () => {
    const events = [
      flip(6, "waiting_input"),
      flip(5, "running"),
      flip(4, "waiting_input"),
      flip(3, "running"),
      { ...flip(2, "running"), type: "lease.acquired", lease_id: "lse_0123456789abcdef" },
      flip(1, "running", "lse_other"),
    ] as never[];
    const groups = groupTimelineEvents(events as never);
    expect(groups.map((g) => g.kind)).toEqual(["statusRun", "single", "single"]);
    const run = groups[0];
    expect(run?.kind === "statusRun" && run.events.length).toBe(4);
    // 2件だけならまとめない
    const two = groupTimelineEvents([flip(2, "running"), flip(1, "waiting_input")] as never);
    expect(two.map((g) => g.kind)).toEqual(["single", "single"]);
  });

  it("エージェントの経過で状態の行き来がそのまま新しい順に出る", () => {
    const detail = {
      agent: (snapshot.agents ?? [])[0],
      leases: snapshot.leases,
      events: [
        flip(5, "waiting_input"),
        flip(4, "running"),
        flip(3, "waiting_input"),
        flip(2, "running"),
        flip(1, "waiting_input"),
      ],
    } as never;
    const { container } = render(<AgentDetailView detail={detail} snapshot={snapshot} now={now} />);
    expect(container.querySelectorAll(".rd-tl-row").length).toBe(5);
  });

  it("enabled が false のエージェントは「無効」と出て、接続中とは出ない", () => {
    const snap: ConsoleSnapshot = {
      ...snapshot,
      leases: [],
      pools: [],
      agents: [],
      hosts: [
        {
          id: "mac-b",
          name: "mac-b",
          start: "relay",
          labels: ["os:macos", "tool:claude", "reach:ssh"],
          labels_reported_at: now.toISOString(),
          max_concurrency: 2,
          one_lease_per_project: false,
          config: { ssh_host: "mac-b" },
          enabled: false,
          sort_order: 10,
          active: 0,
          connected: true,
          created_at: now.toISOString(),
          updated_at: now.toISOString(),
        },
      ],
    };
    const resources = html(snap, { route: "#/resources" });
    expect(resources).toContain("mac-b：無効");
    expect(resources).not.toContain("mac-b：接続中");
    expect(resources).toContain('<span class="dot"></span>無効');
    const overview = html(snap, { route: "#/" });
    expect(overview).toContain("無効");
  });

  it("タスクのメモは要約があれば先に出て、全文は「全文を見る」で開く", () => {
    const task = {
      ...snapshot.tasks[0],
      notes: "agd_0123456789 の長い記録です",
      data: { summary: "短い要約です" },
    };
    const detail = { task, leases: [], artifacts: [], events: [] } as never;
    const { container } = render(<TaskDetailView detail={detail} snapshot={snapshot} now={now} />);
    expect(container.textContent).toContain("短い要約です");
    expect(container.querySelector(".notes-fold")).toBeNull();
    fireEvent.click(container.querySelector("[data-show-notes]") as HTMLElement);
    expect(container.querySelector(".notes-fold")?.textContent).toContain("agd_0123456789");
  });
});

describe("Worker のいまの作業と最後の動き", () => {
  const leaseWith = (minAgo: number, text = "テストを書いています") => ({
    ...(snapshot.leases[0] as ConsoleSnapshot["leases"][number]),
    activity_text: text,
    last_activity_at: new Date(now.getTime() - minAgo * 60_000).toISOString(),
  });
  it("担当カードに作業の1行と最後の動きが出て、15分超でも目立たせない", () => {
    const fresh = leaseWith(3);
    const detail = { task: snapshot.tasks[0], leases: [fresh], artifacts: [], events: [] } as never;
    const first = render(<TaskDetailView detail={detail} snapshot={snapshot} now={now} />);
    const el = first.container.querySelector("[data-lease-activity]");
    expect(el?.textContent).toContain("テストを書いています");
    expect(el?.textContent).toContain("最後の動き 3分前");
    first.unmount();
    const stale = leaseWith(20);
    const detail2 = {
      task: snapshot.tasks[0],
      leases: [stale],
      artifacts: [],
      events: [],
    } as never;
    const second = render(<TaskDetailView detail={detail2} snapshot={snapshot} now={now} />);
    const el2 = second.container.querySelector("[data-lease-activity]");
    expect(el2?.className).toBe("lease-activity");
    expect(el2?.textContent).toContain("最後の動き 20分前");
    expect(el2?.textContent).not.toContain("停止中");
  });
  it("エージェントの詳細に作業の1行が出て、動きの止まった lease も作業パネルの稼働中に出る", () => {
    const lease = leaseWith(20);
    const snap = { ...snapshot, leases: [lease] } as ConsoleSnapshot;
    const detail = {
      agent: (snapshot.agents ?? [])[0],
      leases: [lease],
      events: [],
    } as never;
    const exec = render(<AgentDetailView detail={detail} snapshot={snap} now={now} />);
    expect(exec.container.textContent).toContain("テストを書いています");
    exec.unmount();
    const { container } = renderPanel(snap);
    fireEvent.click(container.querySelector('[data-panel-tab="running"]') as HTMLElement);
    expect(container.querySelector("[data-panel] [data-panel-lease]")?.textContent).toContain(
      "テストを書いています",
    );
  });
  it("閉じた lease には作業の1行を出さない", () => {
    const closed = { ...leaseWith(60), status: "released" };
    const detail = {
      task: snapshot.tasks[0],
      leases: [closed],
      artifacts: [],
      events: [],
    } as never;
    const { container } = render(<TaskDetailView detail={detail} snapshot={snapshot} now={now} />);
    expect(container.querySelector("[data-lease-activity]")).toBeNull();
  });
  it("activity が無い lease では何も出さない", () => {
    const detail = {
      task: snapshot.tasks[0],
      leases: snapshot.leases,
      artifacts: [],
      events: [],
    } as never;
    const { container } = render(<TaskDetailView detail={detail} snapshot={snapshot} now={now} />);
    expect(container.querySelector("[data-lease-activity]")).toBeNull();
  });
});

describe("稼働状況からの判断", () => {
  const makeQuestions = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `agd_q${String(i + 1).padStart(2, "0")}`,
      kind: "question_to_human",
      content: `質問 ${i + 1}`,
      ref: null,
      due_at: null,
      status: "open",
      options: ["はい", "いいえ"],
      created_at: new Date(now.getTime() + i * 1000).toISOString(),
      updated_at: new Date(now.getTime() + i * 1000).toISOString(),
      resolved_at: null,
    }));
  const snapWith = (n: number): ConsoleSnapshot => ({
    ...snapshot,
    agenda: makeQuestions(n) as never,
    summary: {
      ...snapshot.summary,
      agenda: { open_questions: n, due: [] },
    },
  });
  it("トップに2件、作業パネルには全件を表示し、選択した質問だけを版付きで回答する", async () => {
    const snap = snapWith(15);
    const answer = vi.fn(async () => {});
    const view = render(<AppView snapshot={snap} now={now} panelOpen onAnswerQuestion={answer} />);
    expect(view.container.querySelectorAll(".ov-attention .qt-question")).toHaveLength(2);
    const cards = document.querySelectorAll(".panel-sheet .qt-question");
    expect(cards).toHaveLength(15);
    await act(async () => fireEvent.click(cards[4]?.querySelector("button") as HTMLElement));
    expect(answer).toHaveBeenCalledWith(snap.agenda[4]?.id, snap.agenda[4]?.updated_at, "はい");
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it("送信中の再操作を止め、エラー後にもう一度回答できる", async () => {
    let reject!: (reason: Error) => void;
    const answer = vi.fn(
      () =>
        new Promise<void>((_, r) => {
          reject = r;
        }),
    );
    const { container } = render(
      <AppView snapshot={snapWith(1)} now={now} onAnswerQuestion={answer} />,
    );
    const button = container.querySelector<HTMLButtonElement>(".qt-choices button");
    if (!button) throw new Error("選択肢がありません");
    fireEvent.click(button);
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(answer).toHaveBeenCalledTimes(1);
    await act(async () => reject(new Error("更新済みです")));
    expect(container.querySelector("[role=alert]")?.textContent).toContain("更新済みです");
    expect(button.disabled).toBe(false);
  });

  it("回答済みの質問は履歴から現在の版で取り消せる", async () => {
    const snap = snapWith(1);
    snap.decided_agenda = snap.agenda.map((item) => ({
      ...item,
      status: "done",
      resolution: { answer: "はい" },
      resolved_at: item.updated_at,
    }));
    snap.agenda = [];
    const answer = vi.fn(async () => {});
    render(<AppView snapshot={snap} now={now} panelOpen onAnswerQuestion={answer} />);
    await act(async () =>
      fireEvent.click(document.querySelector(".qt-question-answered button") as HTMLElement),
    );
    expect(answer).toHaveBeenCalledWith("agd_q01", snap.decided_agenda[0]?.updated_at, null);
  });
});

describe("プロジェクトの並び替え (FIX-66)", () => {
  const proj = (id: string, sort_order: number) => ({
    id,
    name: id,
    repo: null,
    config: {},
    status: "active",
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
    sort_order,
  });
  // id の順と sort_order の順が違う並びで、表示は sort_order の順 (b, c, a) になる
  const snap66: ConsoleSnapshot = {
    ...snapshot,
    projects: [proj("p-a", 30), proj("p-b", 10), proj("p-c", 20)],
  };
  const rowOrder = (container: HTMLElement) =>
    [...container.querySelectorAll("[data-project-row]")].map((el) =>
      el.getAttribute("data-project-row"),
    );
  const openMenu = (container: HTMLElement, id: string) => {
    const row = container.querySelector(`[data-project-row="${id}"]`) as HTMLElement;
    fireEvent.contextMenu(row);
    return [...container.querySelectorAll("[data-ctx-item]")];
  };
  const clickMenu = (container: HTMLElement, id: string, label: string) => {
    const item = openMenu(container, id).find((el) => el.textContent.includes(label));
    expect(item, `${id} のメニューに「${label}」がある`).toBeDefined();
    fireEvent.click(item as HTMLElement);
  };

  it("左の一覧は sort_order の順に出る", () => {
    const { container } = render(<AppView snapshot={snap66} now={now} />);
    expect(rowOrder(container)).toEqual(["p-b", "p-c", "p-a"]);
  });

  it("メニューの「上へ」「下へ」は先頭と末尾では出ない", () => {
    const { container } = render(<AppView snapshot={snap66} now={now} />);
    const labels = (id: string) => openMenu(container, id).map((el) => el.textContent.trim());
    expect(labels("p-b")).toContain("下へ");
    expect(labels("p-b")).not.toContain("上へ");
    expect(labels("p-c")).toContain("上へ");
    expect(labels("p-c")).toContain("下へ");
    expect(labels("p-a")).toContain("上へ");
    expect(labels("p-a")).not.toContain("下へ");
  });

  it("「下へ」で順が変わり、保存が新しい順で呼ばれる", async () => {
    const sent: { url: string; body: string }[] = [];
    const fetchMock = vi.fn(async (url: string, init?: { body?: string }) => {
      sent.push({ url, body: init?.body ?? "" });
      return { ok: true, json: async () => ({ ok: true }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { container } = render(<AppView snapshot={snap66} now={now} />);
      clickMenu(container, "p-b", "下へ");
      expect(rowOrder(container)).toEqual(["p-c", "p-b", "p-a"]);
      await act(async () => {});
      expect(sent).toHaveLength(1);
      expect(sent[0]?.url).toBe("/api/projects/reorder");
      expect((JSON.parse(sent[0]?.body ?? "{}") as { ids: string[] }).ids).toEqual([
        "p-c",
        "p-b",
        "p-a",
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ドラッグして離すと順が変わり、保存が呼ばれる", async () => {
    const sent: string[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: { body?: string }) => {
      sent.push(init?.body ?? "");
      return { ok: true, json: async () => ({ ok: true }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { container } = render(<AppView snapshot={snap66} now={now} />);
      const first = container.querySelector('[data-project-row="p-b"]') as HTMLElement;
      const third = container.querySelector('[data-project-row="p-a"]') as HTMLElement;
      fireEvent.dragStart(first);
      fireEvent.dragOver(third);
      fireEvent.drop(third);
      // p-a の前 (rect が 0 のため上半分扱い) に入る
      expect(rowOrder(container)).toEqual(["p-c", "p-b", "p-a"]);
      await act(async () => {});
      expect(sent).toHaveLength(1);
      expect((JSON.parse(sent[0] ?? "{}") as { ids: string[] }).ids).toEqual(["p-c", "p-b", "p-a"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("保存に失敗すると元の順へ戻り「保存できませんでした」が出る", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("network");
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { container } = render(<AppView snapshot={snap66} now={now} />);
      clickMenu(container, "p-b", "下へ");
      expect(rowOrder(container)).toEqual(["p-c", "p-b", "p-a"]);
      await act(async () => {});
      await act(async () => {});
      expect(rowOrder(container)).toEqual(["p-b", "p-c", "p-a"]);
      expect(container.querySelector(".nav-save-error")?.textContent).toContain(
        "保存できませんでした",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("プロジェクトを左の一覧から隠す", () => {
  const proj = (id: string, sort_order: number, hidden_at: string | null = null) => ({
    id,
    name: id,
    repo: null,
    config: {},
    status: "active",
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
    sort_order,
    hidden_at,
  });
  const snapOf = (...projects: ReturnType<typeof proj>[]): ConsoleSnapshot => ({
    ...snapshot,
    projects,
  });
  const visibleRows = (container: HTMLElement) =>
    [...container.querySelectorAll("[data-project-row]:not([data-hidden-project])")].map((el) =>
      el.getAttribute("data-project-row"),
    );
  const hiddenRows = (container: HTMLElement) =>
    [...container.querySelectorAll("[data-hidden-project]")].map((el) =>
      el.getAttribute("data-project-row"),
    );
  const openMenu = (container: HTMLElement, id: string) => {
    const row = container.querySelector(`[data-project-row="${id}"]`) as HTMLElement;
    fireEvent.contextMenu(row);
    return [...container.querySelectorAll("[data-ctx-item]")];
  };
  const clickMenu = (container: HTMLElement, id: string, label: string) => {
    const item = openMenu(container, id).find((el) => el.textContent.includes(label));
    expect(item, `${id} のメニューに「${label}」がある`).toBeDefined();
    fireEvent.click(item as HTMLElement);
  };
  const toggle = (container: HTMLElement) =>
    container.querySelector(".nav-hidden-toggle") as HTMLButtonElement | null;
  const stubFetch = () => {
    const sent: { url: string; body: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { body?: string }) => {
        sent.push({ url, body: init?.body ?? "" });
        return { ok: true, json: async () => ({ ok: true }) };
      }),
    );
    return sent;
  };
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("メニューの最後が「一覧から隠す」で、未分類には出ない", () => {
    const { container } = render(<AppView snapshot={snapOf(proj("p-a", 10))} now={now} />);
    const labels = openMenu(container, "p-a").map((el) => el.textContent.trim());
    expect(labels.at(-1)).toBe("一覧から隠す");
    fireEvent.keyDown(document, { key: "Escape" });
    const none = container.querySelector('a[data-nav="project"]:not([data-project-row])');
    fireEvent.contextMenu(none as HTMLElement);
    const noneLabels = [...container.querySelectorAll("[data-ctx-item]")].map((el) =>
      el.textContent.trim(),
    );
    expect(noneLabels).not.toContain("一覧から隠す");
  });

  it("隠すとその場で行が消え、束に入り、Hub へ送って戻せる知らせが出る", async () => {
    const sent = stubFetch();
    try {
      const { container } = render(
        <AppView snapshot={snapOf(proj("p-a", 10), proj("p-b", 20))} now={now} />,
      );
      clickMenu(container, "p-a", "一覧から隠す");
      expect(visibleRows(container)).toEqual(["p-b"]);
      expect(toggle(container)?.textContent).toContain("隠したプロジェクト 1");
      expect(toggle(container)?.getAttribute("aria-expanded")).toBe("false");
      expect(container.textContent).toContain("「p-a」を一覧から隠しました");
      await act(async () => {});
      expect(sent).toEqual([
        { url: "/api/projects/p-a/hidden", body: JSON.stringify({ hidden: true }) },
      ]);
      fireEvent.click(container.querySelector(".ctx-toast-undo-btn") as HTMLElement);
      expect(visibleRows(container)).toEqual(["p-a", "p-b"]);
      expect(toggle(container)).toBeNull();
      await act(async () => {});
      expect(sent.at(-1)).toEqual({
        url: "/api/projects/p-a/hidden",
        body: JSON.stringify({ hidden: false }),
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("隠したものは束を開くと薄く並び、メニューは上へ・下へが無く最後が「一覧に戻す」", async () => {
    const sent = stubFetch();
    try {
      const snap = snapOf(proj("p-a", 10), proj("p-h", 20, now.toISOString()), proj("p-b", 30));
      const { container } = render(<AppView snapshot={snap} now={now} />);
      expect(visibleRows(container)).toEqual(["p-a", "p-b"]);
      expect(hiddenRows(container)).toEqual([]);
      fireEvent.click(toggle(container) as HTMLElement);
      expect(toggle(container)?.getAttribute("aria-expanded")).toBe("true");
      expect(window.localStorage.getItem("qt-console:hidden-projects-open")).toBe("1");
      expect(hiddenRows(container)).toEqual(["p-h"]);
      expect(
        container
          .querySelector('[data-project-row="p-h"]')
          ?.classList.contains("is-hidden-project"),
      ).toBe(true);
      const labels = openMenu(container, "p-h").map((el) => el.textContent.trim());
      expect(labels).not.toContain("上へ");
      expect(labels).not.toContain("下へ");
      expect(labels.at(-1)).toBe("一覧に戻す");
      fireEvent.keyDown(document, { key: "Escape" });
      clickMenu(container, "p-h", "一覧に戻す");
      // 戻すと元の並びの位置 (p-a と p-b の間) に出る
      expect(visibleRows(container)).toEqual(["p-a", "p-h", "p-b"]);
      await act(async () => {});
      expect(sent).toEqual([
        { url: "/api/projects/p-h/hidden", body: JSON.stringify({ hidden: false }) },
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("隠したものを挟んでも上へ・下へは見えている隣と入れ替え、全件の並びを送る", async () => {
    const sent = stubFetch();
    try {
      const snap = snapOf(proj("p-a", 10), proj("p-h", 20, now.toISOString()), proj("p-b", 30));
      const { container } = render(<AppView snapshot={snap} now={now} />);
      const labels = openMenu(container, "p-a").map((el) => el.textContent.trim());
      expect(labels).toContain("下へ");
      fireEvent.keyDown(document, { key: "Escape" });
      clickMenu(container, "p-a", "下へ");
      expect(visibleRows(container)).toEqual(["p-b", "p-a"]);
      await act(async () => {});
      expect(sent[0]?.url).toBe("/api/projects/reorder");
      expect((JSON.parse(sent[0]?.body ?? "{}") as { ids: string[] }).ids).toEqual([
        "p-b",
        "p-h",
        "p-a",
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("隠せなかったら行が一覧へ戻り「保存できませんでした」が出る", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network");
      }),
    );
    try {
      const { container } = render(
        <AppView snapshot={snapOf(proj("p-a", 10), proj("p-b", 20))} now={now} />,
      );
      clickMenu(container, "p-a", "一覧から隠す");
      expect(visibleRows(container)).toEqual(["p-b"]);
      await act(async () => {});
      await act(async () => {});
      expect(visibleRows(container)).toEqual(["p-a", "p-b"]);
      expect(container.querySelector(".nav-save-error")?.textContent).toContain(
        "保存できませんでした",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("終わったタスクの区切り (プロジェクト画面)", () => {
  const finishedTask = (id: string, title: string, status: string, updatedAt: string) => ({
    id,
    project_id: "demo",
    parent_id: null,
    title,
    status,
    notes: "",
    data: {},
    created_at: updatedAt,
    updated_at: updatedAt,
  });
  const withFinished: ConsoleSnapshot = {
    ...snapshot,
    tasks: [
      ...snapshot.tasks,
      finishedTask("tsk_done_1", "終わった作業その1", "done", "2026-11-28T03:00:00.000Z"),
      finishedTask("tsk_cancel_1", "取り消した作業", "cancelled", "2026-11-29T02:00:00.000Z"),
      finishedTask("tsk_done_2", "終わった作業その2", "done", "2026-11-27T03:00:00.000Z"),
      finishedTask(
        "tsk_deploy_1",
        "デプロイ待ちの作業",
        "deploy_waiting",
        "2026-11-29T02:30:00.000Z",
      ),
    ],
  };

  it("finishedTasksOf は done / cancelled だけを新しい順に返し、mergeFinishedTasks は二重に足さない", () => {
    const list = finishedTasksOf(withFinished.tasks, "demo");
    expect(list.map((t) => t.id)).toEqual(["tsk_cancel_1", "tsk_done_1", "tsk_done_2"]);
    expect(finishedTasksOf(withFinished.tasks, null)).toEqual([]);
    // デプロイ待ちは終わったタスクに入れず、進行中の一覧にチップつきで残す
    const { container } = render(
      <AppView snapshot={withFinished} now={now} route="#/projects/demo" />,
    );
    const row = container.querySelector('[data-task-row="tsk_deploy_1"]');
    expect(row?.textContent).toContain("デプロイ待ちの作業");
    expect(row?.textContent).toContain("デプロイ待ち");
    expect(row?.querySelector(".tone-amber")).not.toBeNull();
    const merged = mergeFinishedTasks(list.slice(0, 2), list.slice(1));
    expect(merged.map((t) => t.id)).toEqual(["tsk_cancel_1", "tsk_done_1", "tsk_done_2"]);
  });

  it("最初は閉じていて見出しに件数が出て、開くと完了・取り消しのチップつきで並び、押すと詳細へのリンクになる", () => {
    const { container } = render(
      <AppView snapshot={withFinished} now={now} route="#/projects/demo" />,
    );
    const toggle = container.querySelector("[data-finished-toggle]");
    expect(toggle?.textContent).toContain("終わったタスク 3 件");
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    // 閉じている間は終わったタスクの行は出ない。進行中の行は今までどおり出る
    expect(container.querySelector('[data-task-row="tsk_done_1"]')).toBeNull();
    expect(container.querySelector('[data-task-row="tsk_0123456789abcdef"]')).not.toBeNull();
    fireEvent.click(toggle as HTMLElement);
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    const doneRow = container.querySelector('[data-task-row="tsk_done_1"]');
    expect(doneRow?.textContent).toContain("終わった作業その1");
    expect(doneRow?.textContent).toContain("完了");
    expect(doneRow?.getAttribute("href")).toBe("#/tasks/tsk_done_1");
    const cancelRow = container.querySelector('[data-task-row="tsk_cancel_1"]');
    expect(cancelRow?.textContent).toContain("取り消し");
    expect(cancelRow?.getAttribute("href")).toBe("#/tasks/tsk_cancel_1");
    // 新しい順 (取り消し → その1 → その2)
    const rows = Array.from(container.querySelectorAll("[data-task-row]")).map((r) =>
      r.getAttribute("data-task-row"),
    );
    expect(rows.indexOf("tsk_cancel_1")).toBeLessThan(rows.indexOf("tsk_done_1"));
    expect(rows.indexOf("tsk_done_1")).toBeLessThan(rows.indexOf("tsk_done_2"));
  });

  it("Hub から引く場合は開いた画面で最初のページを取り、もっと見るで20件ずつ読み足す", async () => {
    const all = Array.from({ length: 25 }, (_, i) =>
      finishedTask(
        `tsk_page_${String(i).padStart(2, "0")}`,
        `ページの作業 ${i}`,
        "done",
        new Date(now.getTime() - i * 60_000).toISOString(),
      ),
    );
    const calls: number[] = [];
    const onLoadFinishedTasks = async (_projectId: string | null, offset: number) => {
      calls.push(offset);
      return { tasks: all.slice(offset, offset + 20), total: all.length, limit: 20, offset };
    };
    const { container } = render(
      <AppView
        snapshot={snapshot}
        now={now}
        route="#/projects/demo"
        onLoadFinishedTasks={onLoadFinishedTasks}
      />,
    );
    // 画面を開いた時点で件数を取る (最初のページ)
    await act(async () => {});
    expect(calls).toEqual([0]);
    const toggle = container.querySelector("[data-finished-toggle]");
    expect(toggle?.textContent).toContain("終わったタスク 25 件");
    fireEvent.click(toggle as HTMLElement);
    expect(container.querySelectorAll(".finished-list [data-task-row]")).toHaveLength(20);
    const more = container.querySelector("[data-finished-more]");
    expect(more?.textContent).toContain("あと 5 件");
    fireEvent.click(more as HTMLElement);
    await act(async () => {});
    expect(calls).toEqual([0, 20]);
    expect(container.querySelectorAll(".finished-list [data-task-row]")).toHaveLength(25);
    expect(container.querySelector("[data-finished-more]")).toBeNull();
  });

  it("終わったタスクが本当に0件のプロジェクトでは、区切り自体を出さない", () => {
    const { container } = render(<AppView snapshot={snapshot} now={now} route="#/projects/demo" />);
    expect(container.querySelector("[data-finished-tasks]")).toBeNull();
    expect(container.querySelector("[data-finished-toggle]")).toBeNull();
  });

  it("件数の先読み中は見出しに件数を出さず、読めたら開く前に正しい件数が出る", async () => {
    let resolveCount: (n: number) => void = () => {};
    const countPromise = new Promise<number>((resolve) => {
      resolveCount = resolve;
    });
    const countCalls: (string | null)[] = [];
    const onLoadFinishedTasksCount = (projectId: string | null) => {
      countCalls.push(projectId);
      return countPromise;
    };
    const pageCalls: number[] = [];
    const onLoadFinishedTasks = async (_projectId: string | null, offset: number) => {
      pageCalls.push(offset);
      return {
        tasks: [
          finishedTask("tsk_done_1", "終わった作業その1", "done", "2026-11-28T03:00:00.000Z"),
        ],
        total: 1,
        limit: 20,
        offset,
      };
    };
    const { container } = render(
      <AppView
        snapshot={snapshot}
        now={now}
        route="#/projects/demo"
        onLoadFinishedTasks={onLoadFinishedTasks}
        onLoadFinishedTasksCount={onLoadFinishedTasksCount}
      />,
    );
    // 画面を開いた時点で件数だけを先に読む。一覧はまだ読まない
    expect(countCalls).toEqual(["demo"]);
    expect(pageCalls).toEqual([]);
    const toggle = container.querySelector("[data-finished-toggle]");
    // 読み込み中は「0 件」のような誤読される件数を出さない
    expect(toggle?.textContent).toContain("終わったタスク");
    expect(toggle?.textContent).not.toContain("件");
    await act(async () => {
      resolveCount(1);
    });
    // 開く前に見出しへ正しい件数が出る
    expect(toggle?.textContent).toContain("終わったタスク 1 件");
    expect(pageCalls).toEqual([]);
    // 開いたときに初めて一覧を読む
    fireEvent.click(toggle as HTMLElement);
    await act(async () => {});
    expect(pageCalls).toEqual([0]);
    expect(container.querySelector('[data-task-row="tsk_done_1"]')).not.toBeNull();
  });

  it("件数の先読みが0件なら、読み終わった時点で区切りを出さない", async () => {
    const onLoadFinishedTasksCount = async () => 0;
    const { container } = render(
      <AppView
        snapshot={snapshot}
        now={now}
        route="#/projects/demo"
        onLoadFinishedTasksCount={onLoadFinishedTasksCount}
      />,
    );
    await act(async () => {});
    expect(container.querySelector("[data-finished-tasks]")).toBeNull();
  });
});

describe("プロジェクト画面でタスクを消す", () => {
  const ctxLabels = (container: HTMLElement) =>
    [...container.querySelectorAll("[data-ctx-item]")].map((el) => el.textContent.trim());
  const pickCtx = async (container: HTMLElement, label: string) => {
    const item = [...container.querySelectorAll("[data-ctx-item]")].find(
      (el) => el.textContent.trim() === label,
    ) as HTMLElement;
    await act(async () => {
      fireEvent.click(item);
    });
  };

  it("行の「…」と右クリックのメニューの最後に「タスクを消す」があり、ほかの画面には出ない", async () => {
    const onCancelTask = vi.fn(async () => undefined);
    const { container } = render(
      <AppView snapshot={snapshot} now={now} route="#/projects/demo" onCancelTask={onCancelTask} />,
    );
    const row = container.querySelector('[data-task-row="tsk_0123456789abcdef"]') as HTMLElement;
    // 「…」から開く
    const wrap = row.closest(".task-row-wrap") as HTMLElement;
    expect(wrap).not.toBeNull();
    fireEvent.click(wrap.querySelector('button[aria-label="その他の操作"]') as HTMLElement);
    const labels = ctxLabels(container);
    expect(labels[labels.length - 1]).toBe("タスクを消す");
    const del = [...container.querySelectorAll("[data-ctx-item]")].find(
      (el) => el.textContent.trim() === "タスクを消す",
    );
    expect(del?.className).toContain("danger");
    // 右クリックでも同じメニュー
    fireEvent.contextMenu(row);
    expect(ctxLabels(container)).toEqual(labels);
  });

  it("消すと行が外れて終わったタスクが1つ増え、6秒後に Hub へ送る", async () => {
    vi.useFakeTimers();
    try {
      const onCancelTask = vi.fn(async () => undefined);
      const withDone: ConsoleSnapshot = {
        ...snapshot,
        tasks: [
          ...snapshot.tasks,
          {
            id: "tsk_done_x",
            project_id: "demo",
            parent_id: null,
            title: "終わった作業",
            status: "done",
            notes: "",
            data: {},
            created_at: now.toISOString(),
            updated_at: now.toISOString(),
          },
        ],
      };
      const { container } = render(
        <AppView
          snapshot={withDone}
          now={now}
          route="#/projects/demo"
          onCancelTask={onCancelTask}
        />,
      );
      expect(container.querySelector("[data-finished-toggle]")?.textContent).toContain(
        "終わったタスク 1 件",
      );
      const row = container.querySelector('[data-task-row="tsk_0123456789abcdef"]') as HTMLElement;
      fireEvent.contextMenu(row);
      await pickCtx(container, "タスクを消す");
      expect(container.querySelector('[data-task-row="tsk_0123456789abcdef"]')).toBeNull();
      expect(screen.getByText("「シナリオの直し」を消しました")).toBeTruthy();
      expect(screen.getByRole("button", { name: "元に戻す" })).toBeTruthy();
      expect(container.querySelector("[data-finished-toggle]")?.textContent).toContain(
        "終わったタスク 2 件",
      );
      expect(onCancelTask).not.toHaveBeenCalled();
      await act(async () => {
        vi.advanceTimersByTime(6000);
      });
      expect(onCancelTask).toHaveBeenCalledWith("tsk_0123456789abcdef");
      expect(screen.queryByText("「シナリオの直し」を消しました")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("戻すアイコンを押すと行が戻り、Hub には何も送られない", async () => {
    vi.useFakeTimers();
    try {
      const onCancelTask = vi.fn(async () => undefined);
      const { container } = render(
        <AppView
          snapshot={snapshot}
          now={now}
          route="#/projects/demo"
          onCancelTask={onCancelTask}
        />,
      );
      const row = container.querySelector('[data-task-row="tsk_0123456789abcdef"]') as HTMLElement;
      fireEvent.contextMenu(row);
      await pickCtx(container, "タスクを消す");
      expect(container.querySelector('[data-task-row="tsk_0123456789abcdef"]')).toBeNull();
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "元に戻す" }));
      });
      expect(container.querySelector('[data-task-row="tsk_0123456789abcdef"]')).not.toBeNull();
      await act(async () => {
        vi.advanceTimersByTime(10000);
      });
      expect(onCancelTask).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("続けて別のタスクを消したら、前の分はその場で送る", async () => {
    vi.useFakeTimers();
    try {
      const onCancelTask = vi.fn(async () => undefined);
      const { container } = render(
        <AppView
          snapshot={snapshot}
          now={now}
          route="#/projects/demo"
          onCancelTask={onCancelTask}
        />,
      );
      const first = container.querySelector(
        '[data-task-row="tsk_0123456789abcdef"]',
      ) as HTMLElement;
      fireEvent.contextMenu(first);
      await pickCtx(container, "タスクを消す");
      expect(onCancelTask).not.toHaveBeenCalled();
      const second = container.querySelector(
        '[data-task-row="tsk_fedcba9876543210"]',
      ) as HTMLElement;
      fireEvent.contextMenu(second);
      await pickCtx(container, "タスクを消す");
      expect(onCancelTask).toHaveBeenCalledTimes(1);
      expect(onCancelTask).toHaveBeenCalledWith("tsk_0123456789abcdef");
      await act(async () => {
        vi.advanceTimersByTime(6000);
      });
      expect(onCancelTask).toHaveBeenCalledTimes(2);
      expect(onCancelTask).toHaveBeenLastCalledWith("tsk_fedcba9876543210");
    } finally {
      vi.useRealTimers();
    }
  });

  it("戻せる知らせの間にページを離れたら、6秒を待たず keepalive で送る", async () => {
    vi.useFakeTimers();
    try {
      const onCancelTask = vi.fn(async () => undefined);
      const { container } = render(
        <AppView
          snapshot={snapshot}
          now={now}
          route="#/projects/demo"
          onCancelTask={onCancelTask}
        />,
      );
      const row = container.querySelector('[data-task-row="tsk_0123456789abcdef"]') as HTMLElement;
      fireEvent.contextMenu(row);
      await pickCtx(container, "タスクを消す");
      expect(onCancelTask).not.toHaveBeenCalled();
      await act(async () => {
        window.dispatchEvent(new Event("pagehide"));
      });
      expect(onCancelTask).toHaveBeenCalledTimes(1);
      expect(onCancelTask).toHaveBeenCalledWith("tsk_0123456789abcdef", true);
      await act(async () => {
        vi.advanceTimersByTime(10000);
      });
      expect(onCancelTask).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("戻せる知らせの間にタブが隠れたら、その場で送る", async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    try {
      const onCancelTask = vi.fn(async () => undefined);
      const { container } = render(
        <AppView
          snapshot={snapshot}
          now={now}
          route="#/projects/demo"
          onCancelTask={onCancelTask}
        />,
      );
      const row = container.querySelector('[data-task-row="tsk_0123456789abcdef"]') as HTMLElement;
      fireEvent.contextMenu(row);
      await pickCtx(container, "タスクを消す");
      expect(onCancelTask).not.toHaveBeenCalled();
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(onCancelTask).toHaveBeenCalledTimes(1);
      expect(onCancelTask).toHaveBeenCalledWith("tsk_0123456789abcdef");
    } finally {
      hidden.mockRestore();
      vi.useRealTimers();
    }
  });

  it("Hub に断られたら理由を画面に出し、行を戻す", async () => {
    vi.useFakeTimers();
    try {
      const reason = "開いた PR (owner/repo#9) があるため消せません";
      const onCancelTask = vi.fn(async () => {
        throw new Error(reason);
      });
      const { container } = render(
        <AppView
          snapshot={snapshot}
          now={now}
          route="#/projects/demo"
          onCancelTask={onCancelTask}
        />,
      );
      const row = container.querySelector('[data-task-row="tsk_0123456789abcdef"]') as HTMLElement;
      fireEvent.contextMenu(row);
      await pickCtx(container, "タスクを消す");
      await act(async () => {
        vi.advanceTimersByTime(6000);
        await Promise.resolve();
      });
      expect(screen.getByText(`消せませんでした（${reason}）`)).toBeTruthy();
      expect(container.querySelector('[data-task-row="tsk_0123456789abcdef"]')).not.toBeNull();
      // 理由は通常の知らせ (1.6秒) より長く出す
      await act(async () => {
        vi.advanceTimersByTime(2000);
      });
      expect(screen.getByText(`消せませんでした（${reason}）`)).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("判断待ちカードの「…」と画面遷移のアニメーション", () => {
  it("パネルのタブの中身は切り替え用のアニメーション付きで作り直される", () => {
    const { container: panelEl } = renderPanel(snapshot);
    const waiting = panelEl.querySelector(".panel-tab-panel") as HTMLElement;
    expect(waiting).not.toBeNull();
    const runningTab = panelEl.querySelector('[data-panel-tab="running"]') as HTMLElement;
    fireEvent.click(runningTab);
    const running = panelEl.querySelector(".panel-tab-panel") as HTMLElement;
    expect(running).not.toBeNull();
    expect(running).not.toBe(waiting);
  });

  it("画面遷移で中央カラムが作り直され、同じ画面の再描画では作り直されない", () => {
    const { container, rerender } = render(
      <AppView snapshot={snapshot} now={now} route="#/tasks/tsk_fedcba9876543210" />,
    );
    const main1 = container.querySelector("main.center") as HTMLElement;
    expect(main1).not.toBeNull();
    rerender(<AppView snapshot={snapshot} now={now} route="#/tasks/tsk_fedcba9876543210" />);
    expect(container.querySelector("main.center")).toBe(main1);
    rerender(<AppView snapshot={snapshot} now={now} route="#/resources" />);
    const main2 = container.querySelector("main.center") as HTMLElement;
    expect(main2).not.toBeNull();
    expect(main2).not.toBe(main1);
  });
});

describe("タスクがいま何を待っているか", () => {
  it("担当が決まる前も起動待ちの理由を見出しの下で確認できる", () => {
    const task = { ...(snapshot.tasks[0] as ConsoleSnapshot["tasks"][number]), status: "open" };
    const detail = {
      task,
      leases: [],
      artifacts: [],
      events: [],
      start: { status: "queued" as const, kind: "codex", reason: "project_busy" },
    };
    const { container } = render(<TaskDetailView detail={detail} snapshot={snapshot} now={now} />);
    expect(container.querySelector("[data-task-now]")?.textContent).toBe(
      "いま同じプロジェクトの作業が終わるのを待っています",
    );
  });

  it("レビューのタスクは、PR の番号と Worker の作業が済んだことを見出しの下に出す", () => {
    const task = { ...(snapshot.tasks[0] as ConsoleSnapshot["tasks"][number]), status: "review" };
    const detail = {
      task,
      leases: [
        { ...(snapshot.leases[0] as ConsoleSnapshot["leases"][number]), status: "released" },
      ],
      artifacts: [
        {
          id: "art_1",
          task_id: task.id,
          lease_id: null,
          kind: "pr",
          ref: "sample-team-org/color-journal#419",
          state: "open",
          data: {},
          created_at: now.toISOString(),
          updated_at: now.toISOString(),
        },
      ],
      events: [],
    } as never;
    const { container } = render(<TaskDetailView detail={detail} snapshot={snapshot} now={now} />);
    expect(container.querySelector("[data-task-now]")?.textContent).toBe(
      "いまPR #419 のマージ待ちです（Worker の作業は済み）",
    );
  });
});

describe("作業パネルの下の欄", () => {
  const interrupted: ConsoleSnapshot = {
    ...snapshot,
    tasks: [
      ...snapshot.tasks,
      {
        id: "tsk_1111111111111111",
        project_id: "demo",
        parent_id: null,
        title: "中断した作業",
        status: "interrupted",
        notes: "",
        data: {},
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
      },
    ],
    prs: [
      ...snapshot.prs,
      {
        id: "art_2222222222222222",
        ref: "sample-team/demo#13",
        state: "open",
        task_id: null,
        lease_id: null,
        task_title: null,
        project_id: "demo",
        project_repo: "sample-team/demo",
        updated_at: now.toISOString(),
        title: "下書きの PR",
        url: "https://github.com/sample-team/demo/pull/13",
        draft: true,
        ci: null,
      },
    ],
  };
  const labels = (container: HTMLElement) =>
    [...container.querySelectorAll("[data-ctx-item]")].map((el) => el.textContent.trim());

  it("レビュー待ちは開いている PR を状態の順に1行ずつ出し、状態は文字でなくアイコンの説明に載せる", () => {
    const { container } = renderPanel(interrupted);
    const rows = [...container.querySelectorAll("[data-panel] [data-review-row]")];
    expect(rows.map((r) => r.getAttribute("data-review-row"))).toEqual(["ok", "draft"]);
    const first = rows[0] as HTMLElement;
    expect(first.textContent).toBe("#12設定にキーマップを足す");
    expect(first.querySelector('[role="img"]')?.getAttribute("title")).toBe("マージ可");
    const link = first.querySelector("a") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("https://github.com/sample-team/demo/pull/12");
    expect(link.getAttribute("target")).toBe("_blank");
    fireEvent.click(first.querySelector('button[aria-label="その他の操作"]') as HTMLElement);
    expect(labels(container)).toEqual(["PR を開く", "URL をコピー"]);
  });

  it("開いている PR が無ければ下の欄は出さない", () => {
    const calm: ConsoleSnapshot = { ...snapshot, leases: [], prs: [] };
    const { container } = renderPanel(calm);
    expect(container.querySelector("[data-panel] .panel-bottom")).toBeNull();
    expect(container.querySelector("[data-panel] [data-panel-review]")).toBeNull();
  });
});

describe("エージェントとホストの設定", () => {
  const snap: ConsoleSnapshot = {
    ...resourcesSnapshot,
    leases: [],
    agents: (resourcesSnapshot.agents ?? []).map((a) =>
      a.id === "claude-api" ? { ...a, enabled: false } : a,
    ),
  };

  it("無効エージェントは薄く「無効」と出て、一覧の「…」にも優先順位の行がある", () => {
    const { container } = render(<AppView snapshot={snap} now={now} route="#/resources" />);
    const row = container.querySelector('[data-agent="claude-api"]');
    expect(row?.classList.contains("res-dim")).toBe(true);
    expect(row?.textContent).toContain("無効");
    fireEvent.click(container.querySelector('button[aria-label="Claude の設定"]') as HTMLElement);
    const menu = document.body.querySelector(".exec-menu");
    expect(menu?.textContent).toContain("有効");
    expect(menu?.textContent).toContain("同時実行数");
    expect(menu?.textContent).toContain("上限なし");
    expect(menu?.textContent).toContain("優先順位");
    expect(menu?.textContent).toContain("上から 1 番目");
  });

  it("エージェントとホストの一覧は sort_order の順に並ぶ", () => {
    const shuffled: ConsoleSnapshot = {
      ...snap,
      agents: [...(snap.agents ?? [])].reverse(),
      hosts: [...(snap.hosts ?? [])].reverse(),
    };
    const { container } = render(<AppView snapshot={shuffled} now={now} route="#/resources" />);
    expect(
      [...container.querySelectorAll("[data-host]")].map((el) => el.getAttribute("data-host")),
    ).toEqual(["mac-a", "mac-b", "win-a", "cloud"]);
    const agentIds = [...container.querySelectorAll("[data-agent]")].map((el) =>
      el.getAttribute("data-agent"),
    );
    // 枠ごとに分かれるが、枠の中と枠の並びは優先順位
    expect(agentIds).toEqual(["claude", "claude-api", "muse"]);
  });

  it("エージェントを無効にすると保存が呼ばれ、「元に戻す」で戻る", async () => {
    const sent: { url: string; body: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { body?: string }) => {
        sent.push({ url, body: init?.body ?? "" });
        return { ok: true, json: async () => ({ ok: true }) };
      }),
    );
    try {
      const { container } = render(<AppView snapshot={snap} now={now} route="#/resources" />);
      fireEvent.click(
        container.querySelector('button[aria-label="Claude API の設定"]') as HTMLElement,
      );
      fireEvent.click(
        document.body.querySelector('button[aria-label="Claude API を有効にする"]') as HTMLElement,
      );
      await act(async () => {});
      expect(sent[0]?.url).toBe("/api/agents/claude-api/settings");
      expect(JSON.parse(sent[0]?.body ?? "{}")).toEqual({ enabled: true, max_concurrency: 1 });
      expect(container.querySelector('[data-agent="claude-api"]')?.textContent).toContain("0 / 1");
      fireEvent.click(screen.getByLabelText("元に戻す"));
      await act(async () => {});
      expect(JSON.parse(sent[1]?.body ?? "{}")).toEqual({ enabled: false, max_concurrency: 1 });
      expect(container.querySelector('[data-agent="claude-api"]')?.textContent).toContain("無効");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("台の同時実行数を増やすと、変えない enabled もいまの値で送られる", async () => {
    const sent: { url: string; body: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { body?: string }) => {
        sent.push({ url, body: init?.body ?? "" });
        return { ok: true, json: async () => ({ ok: true }) };
      }),
    );
    try {
      const { container } = render(<AppView snapshot={snap} now={now} route="#/resources" />);
      fireEvent.click(container.querySelector('button[aria-label="mac-b の設定"]') as HTMLElement);
      fireEvent.click(document.body.querySelector('button[aria-label="増やす"]') as HTMLElement);
      await act(async () => {});
      expect(sent[0]?.url).toBe("/api/hosts/mac-b/settings");
      expect(JSON.parse(sent[0]?.body ?? "{}")).toEqual({ enabled: true, max_concurrency: 3 });
      expect(container.querySelector('[data-host="mac-b"]')?.textContent).toContain("1 / 3");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("成果物", () => {
  const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000).toISOString();
  const brief = (
    id: string,
    kind: string,
    ref: string,
    title: string | null,
    minutes: number,
    state: string | null = null,
  ) => ({
    id,
    task_id: "tsk_0123456789abcdef",
    lease_id: "lse_0123456789abcdef",
    kind,
    ref,
    state,
    title,
    created_at: minutesAgo(minutes),
  });

  it("タスクの詳細の成果物も同じ行で出し、機械の記録とブランチも出したままにする", () => {
    const { container } = render(
      <TaskDetailView
        snapshot={snapshot}
        now={now}
        detail={{
          task: snapshot.tasks[0] as ConsoleSnapshot["tasks"][number],
          leases: [],
          events: [],
          artifacts: [
            {
              id: "x1",
              task_id: "tsk_0123456789abcdef",
              lease_id: null,
              kind: "pr",
              ref: "sample-team/demo#12",
              state: "open",
              data: { title: "キーマップを足す", branch: "work/tsk_0123" },
              created_at: minutesAgo(10),
              updated_at: minutesAgo(10),
            },
            {
              id: "x2",
              task_id: "tsk_0123456789abcdef",
              lease_id: null,
              kind: "verify_check",
              ref: "sample-team/demo@8962bf4",
              state: "passed",
              data: {},
              created_at: minutesAgo(20),
              updated_at: minutesAgo(20),
            },
          ],
        }}
      />,
    );
    const rows = [...container.querySelectorAll<HTMLElement>("[data-artifact-row]")];
    expect(rows).toHaveLength(2);
    expect(rows[0]?.getAttribute("target")).toBe("_blank");
    expect(rows[0]?.querySelector(".artifact-sub")?.textContent).toBe(
      "PR · レビュー待ち · work/tsk_0123 · 10分前",
    );
    expect(rows[1]?.querySelector(".artifact-title")?.textContent).toBe("demo@8962bf4");
    expect(rows[1]?.querySelector(".artifact-sub")?.textContent).toBe("verify_check · 20分前");
  });

  it("左の一覧の「成果物」から開き、種類のタブ・日付の区切り・プロジェクトと出どころを出す", async () => {
    const onLoad = vi.fn(async (q: { group: string; cursor?: unknown }) => ({
      items: q.cursor
        ? [
            {
              ...brief("r3", "doc", "https://claude.ai/artifact/c", "前の週のまとめ", 60 * 24 * 5),
              task_title: "まとめ",
              project_id: "demo",
              agent_name: null,
            },
          ]
        : [
            {
              ...brief("r1", "doc", "https://claude.ai/artifact/a", null, 5),
              task_title: "シナリオの直し",
              project_id: "demo",
              agent_name: "Mac1",
            },
            {
              ...brief("r2", "pr", "sample-team/demo#12", "キーマップを足す", 60 * 20, "merged"),
              task_title: "シナリオの直し",
              project_id: "demo",
              agent_name: "Mac1",
            },
          ],
      counts: q.cursor ? null : { report: 2, pr: 0, commit: 7 },
      next_cursor: q.cursor ? null : { created_at: minutesAgo(60 * 20), id: "r2" },
    }));
    const { container, findByText } = render(
      <AppView snapshot={snapshot} now={now} route="#/artifacts" onLoadArtifacts={onLoad} />,
    );
    expect(container.querySelector('[data-nav="artifacts"]')?.classList.contains("is-active")).toBe(
      true,
    );
    expect(container.querySelector(".center-header")).toBeNull();
    expect(container.querySelector(".mobile-header [data-panel-toggle]")).toBeNull();
    await findByText("今日");
    expect(onLoad).toHaveBeenCalledWith({ group: "report", project_id: null });
    const tabs = [...container.querySelectorAll("[data-artifact-tab]")].map((t) => t.textContent);
    // 0 件の種類は数を出さない
    expect(tabs).toEqual(["レポート 2", "PR", "コミット 7"]);
    const items = [...container.querySelectorAll<HTMLElement>("[data-artifact-item]")];
    // 題の無い成果物はタスクの題で出す
    expect(items[0]?.querySelector(".art-title")?.textContent).toBe("シナリオの直し");
    expect(items[0]?.querySelector(".art-meta-text")?.textContent).toBe("Demo · Mac1 · 5分前");
    expect(items[0]?.querySelector("a")?.getAttribute("target")).toBe("_blank");
    expect(items[1]?.querySelector(".art-state")?.textContent).toBe("マージ済み");
    expect([...container.querySelectorAll(".art-day-label")].map((d) => d.textContent)).toEqual([
      "今日",
      "昨日",
    ]);
    fireEvent.click(container.querySelector("[data-artifacts-more]") as HTMLElement);
    await findByText("前の週のまとめ");
    expect(onLoad).toHaveBeenLastCalledWith({
      group: "report",
      project_id: null,
      cursor: { created_at: minutesAgo(60 * 20), id: "r2" },
    });
    expect(container.querySelector("[data-artifacts-more]")).toBeNull();
    await act(async () => {
      fireEvent.click(container.querySelector('[data-artifact-tab="pr"]') as HTMLElement);
    });
    expect(onLoad).toHaveBeenLastCalledWith({ group: "pr", project_id: null });
  });

  it("成果物の行のプロジェクトは、左の一覧と同じ目印 (絵文字、無ければ色の四角) で出す", async () => {
    const withEmoji: ConsoleSnapshot = {
      ...snapshot,
      projects: [
        { ...snapshot.projects[0], emoji: "🧪", display_name: null },
        {
          ...snapshot.projects[0],
          id: "plain",
          name: "Plain",
          repo: null,
          emoji: null,
          display_name: null,
        },
      ],
    } as ConsoleSnapshot;
    const onLoad = vi.fn(async () => ({
      items: [
        {
          ...brief("e1", "doc", "https://claude.ai/artifact/e", "絵文字あり", 5),
          project_id: "demo",
          task_title: null,
          agent_name: null,
        },
        {
          ...brief("e2", "doc", "https://claude.ai/artifact/f", "絵文字なし", 6),
          project_id: "plain",
          task_title: null,
          agent_name: null,
        },
      ],
      counts: null,
      next_cursor: null,
    }));
    const { container, findByText } = render(
      <AppView snapshot={withEmoji} now={now} route="#/artifacts" onLoadArtifacts={onLoad} />,
    );
    await findByText("絵文字あり");
    const items = [...container.querySelectorAll<HTMLElement>("[data-artifact-item]")];
    expect(items[0]?.querySelector(".art-meta .proj-mark-emoji")?.textContent).toBe("🧪");
    expect(items[0]?.querySelector(".art-meta .proj-swatch")).toBeNull();
    expect(items[1]?.querySelector(".art-meta .proj-mark-emoji")).toBeNull();
    expect(items[1]?.querySelector(".art-meta .proj-swatch")).not.toBeNull();
  });
});

describe("確認事項の画面", () => {
  const item = (over: Record<string, unknown>) => ({
    id: "agd_x",
    kind: "followup",
    content: "フォローアップの本文",
    ref: null,
    due_at: null,
    status: "open",
    created_at: new Date(now.getTime() - 20 * 60_000).toISOString(),
    updated_at: now.toISOString(),
    resolved_at: null,
    ref_title: null,
    ...over,
  });
  it("左の一覧の「記憶」の下の「確認事項」から開き、区切り・チップ・関わるものを出す。行を押すと開閉する", async () => {
    const onLoad = vi.fn(async (q: { status: string; cursor?: string | null }) => ({
      items:
        q.status === "done"
          ? [
              item({
                id: "agd_done1",
                kind: "waiting_on",
                content: "完了した確認事項",
                status: "done",
                resolved_at: new Date(now.getTime() - 60 * 60_000).toISOString(),
              }),
            ]
          : q.cursor
            ? [item({ id: "agd_more", content: "続きの確認事項" })]
            : [
                item({
                  id: "agd_over",
                  content: "期限超過確認事項",
                  ref: "tsk_0123456789abcdef",
                  ref_title: "シナリオの直し",
                  due_at: new Date(now.getTime() - 36 * 60 * 60_000).toISOString(),
                  created_at: new Date(now.getTime() - 2 * 24 * 60 * 60_000).toISOString(),
                }),
                item({
                  id: "agd_soon",
                  content: "期限が近い確認事項",
                  due_at: new Date(now.getTime() + 12 * 60 * 60_000).toISOString(),
                }),
                item({
                  id: "agd_rule",
                  kind: "rule_candidate",
                  content: "直して（要約: 要約の文）",
                }),
              ],
      next_cursor: q.status === "open" && !q.cursor ? "cursor-1" : null,
    }));
    const withCount: ConsoleSnapshot = { ...snapshot, agenda_open_count: 7 };
    const { container, findByText } = render(
      <AppView snapshot={withCount} now={now} route="#/agenda" onLoadAgenda={onLoad} />,
    );
    const nav = container.querySelector('[data-nav="agenda"]');
    expect(nav?.classList.contains("is-active")).toBe(true);
    expect(nav?.textContent).toContain("確認事項");
    expect(nav?.textContent).toContain("7");
    // 「記憶」のすぐ下に置く
    expect(container.querySelector('[data-nav="memory"]')?.nextElementSibling).toBe(nav);
    expect(container.querySelector(".center-header")).toBeNull();
    expect(container.querySelector(".mobile-header [data-panel-toggle]")).toBeNull();
    await findByText("期限超過確認事項");
    expect(onLoad).toHaveBeenCalledWith({ status: "open" });
    expect(
      [...container.querySelectorAll(".agenda-group-label")].map((g) => g.textContent),
    ).toEqual(["期限超過", "期限あり", "期限なし"]);
    expect([...container.querySelectorAll("[data-agenda-tab]")].map((t) => t.textContent)).toEqual([
      "未完了 7",
      "完了",
    ]);
    const rows = [...container.querySelectorAll<HTMLElement>("[data-agenda-item]")];
    // 期限のチップは日本時間で、過ぎたものは赤・24時間を切るものは琥珀
    expect(rows[0]?.querySelector(".agenda-chip")?.textContent).toContain("1日超過");
    expect(rows[0]?.querySelector(".agenda-chip")?.classList.contains("chip-red")).toBe(true);
    expect(rows[0]?.querySelector(".agenda-meta-desktop a")?.getAttribute("href")).toBe(
      "#/tasks/tsk_0123456789abcdef",
    );
    expect(rows[0]?.querySelector(".agenda-meta-desktop a")?.textContent).toBe("シナリオの直し");
    expect(rows[0]?.querySelector(".agenda-time")?.textContent).toBe("2日前");
    expect(rows[1]?.querySelector(".agenda-chip")?.textContent).toContain("あと12時間");
    expect(rows[1]?.querySelector(".agenda-chip")?.classList.contains("chip-amber")).toBe(true);
    expect(rows[2]?.querySelector(".agenda-body")?.textContent).toBe("直して（要約: 要約の文）");
    expect(rows[2]?.querySelector(".agenda-meta-desktop")?.textContent).toContain("ルール候補");
    // 行を押すと全文が開き、もう一度押すと閉じる
    fireEvent.click(rows[2] as HTMLElement);
    expect(rows[2]?.classList.contains("is-open")).toBe(true);
    expect(rows[2]?.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(rows[2] as HTMLElement);
    expect(rows[2]?.classList.contains("is-open")).toBe(false);
    // 続きは cursor で引く
    fireEvent.click(container.querySelector("[data-agenda-more]") as HTMLElement);
    await findByText("続きの確認事項");
    expect(onLoad).toHaveBeenLastCalledWith({ status: "open", cursor: "cursor-1" });
    expect(container.querySelector("[data-agenda-more]")).toBeNull();
    // 「完了」は区切らず、チップを出さず、閉じた時刻を出す
    fireEvent.click(container.querySelector('[data-agenda-tab="done"]') as HTMLElement);
    await findByText("完了した確認事項");
    expect(onLoad).toHaveBeenLastCalledWith({ status: "done" });
    expect(container.querySelector(".agenda-group-label")).toBeNull();
    const doneRow = container.querySelector("[data-agenda-item]");
    expect(doneRow?.querySelector(".agenda-chip")).toBeNull();
    expect(doneRow?.querySelector(".agenda-time")?.textContent).toBe("1時間前");
    expect(doneRow?.querySelector(".agenda-meta-desktop")?.textContent).toContain("結果待ち");
  });
  it("空と読み込みの失敗を出す。0件なら左の一覧に数を出さない", async () => {
    const empty = render(
      <AppView
        snapshot={{ ...snapshot, agenda_open_count: 0 }}
        now={now}
        route="#/agenda"
        onLoadAgenda={async () => ({ items: [], next_cursor: null })}
      />,
    );
    await empty.findByText("未完了の確認事項はありません");
    expect(empty.container.querySelector('[data-nav="agenda"]')?.textContent).not.toContain("0");
    fireEvent.click(empty.container.querySelector('[data-agenda-tab="done"]') as HTMLElement);
    await empty.findByText("過去 7 日間に完了した確認事項はありません");
    const failed = render(
      <AppView
        snapshot={snapshot}
        now={now}
        route="#/agenda"
        onLoadAgenda={async () => {
          throw new Error("HTTP 500");
        }}
      />,
    );
    await failed.findByText("読み込めませんでした（HTTP 500）");
  });
});
