import type { ConsoleSnapshot, ConsoleTaskDetail } from "@quartetto/core/pure/console";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { requestAction } from "../src/console-actions.js";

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
  conversation: [],
  conductor: null,
};

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** 開いているシート (role=dialog) が閉じたか。Radix は閉じると data-state=closed になり、やがて外れる */
function expectSheetClosed(): void {
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog === null || dialog.getAttribute("data-state") === "closed").toBe(true);
}

async function waitForDialog(): Promise<HTMLElement> {
  let dialog: HTMLElement | null = null;
  await waitFor(() => {
    dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute("data-state")).toBe("open");
  });
  if (!dialog) throw new Error("シートが開きませんでした");
  return dialog;
}

describe("スマホ幅でシートから開く (client.tsx の document 側の処理)", () => {
  afterAll(async () => {
    // client.tsx の描き直しが環境の終了後に残らないよう、最後の反映を待ってから終える
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
  });

  const messages: unknown[] = [];
  beforeAll(async () => {
    document.body.innerHTML = '<div id="app"></div>';
    // スマホ幅 (390px) として扱う。作業パネルのボタンがシートを開く側になる
    Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/messages") messages.push(JSON.parse(String(init?.body)));
      // /api/wait は長い待ち受け。テストでは返さない
      if (url.includes("/api/wait")) return new Promise<Response>(() => {});
      if (url.includes("/api/snapshot")) return Promise.resolve(jsonResponse(snapshot));
      const taskMatch = /\/api\/tasks\/(.+)$/.exec(url);
      if (taskMatch) {
        const task = snapshot.tasks.find((t) => t.id === decodeURIComponent(taskMatch[1] ?? ""));
        const fallback = snapshot.tasks[0] as (typeof snapshot.tasks)[number];
        const detail: ConsoleTaskDetail = {
          task: task ?? fallback,
          leases: [],
          artifacts: [],
          events: [],
        };
        return Promise.resolve(jsonResponse(detail));
      }
      if (url.includes("/finished-tasks")) {
        return Promise.resolve(jsonResponse({ tasks: [], total: 0, limit: 20, offset: 0 }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    await act(async () => {
      await import("../src/client.js");
    });
    await waitFor(() => {
      expect(document.querySelector("[data-hamburger]")).not.toBeNull();
    });
  });

  it("送信後は描き直した入力欄へフォーカスを戻す", async () => {
    const input = document.querySelector<HTMLTextAreaElement>("[data-note-text]");
    const button = document.querySelector<HTMLButtonElement>("[data-send-note]");
    if (!input || !button) throw new Error("入力欄がありません");
    fireEvent.change(input, { target: { value: "質問" } });
    await act(async () => {
      fireEvent.click(button);
    });
    expect(messages.at(-1)).toEqual({ action: "note", ref: null, text: "質問" });
    await waitFor(() => {
      const next = document.querySelector<HTMLTextAreaElement>("[data-note-text]");
      expect(next).not.toBe(input);
      expect(next?.value).toBe("");
      expect(document.activeElement).toBe(next);
    });
  });

  it("サイドバーのシートでプロジェクトのリンクを押すとシートが閉じる", async () => {
    const hamburger = document.querySelector("[data-hamburger]");
    if (!hamburger) throw new Error("ハンバーガーがありません");
    fireEvent.click(hamburger);
    const dialog = await waitForDialog();
    // シートの中身は Portal で [data-sidebar] の外に出る (閉じる処理が届いていなかった原因)
    const link = dialog.querySelector('a[href="#/projects/demo"]');
    if (!link) throw new Error("シート内にプロジェクトのリンクがありません");
    expect(link.closest("[data-sidebar]")).toBeNull();
    fireEvent.click(link);
    // jsdom の # 遷移は遅れて届くため、閉じたことと合わせて待つ
    await waitFor(() => {
      expectSheetClosed();
      expect(window.location.hash).toBe("#/projects/demo");
    });
  });

  it("作業パネルのシートでタスクのリンクを押すとシートが閉じてタスクが見える", async () => {
    window.location.hash = "#/conductor";
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const toggle = document.querySelector("[data-panel-toggle]");
    if (!toggle) throw new Error("作業パネルのボタンがありません");
    fireEvent.click(toggle);
    const dialog = await waitForDialog();
    const link = dialog.querySelector('a[href="#/tasks/tsk_fedcba9876543210"]');
    if (!link) throw new Error("シート内にタスクのリンクがありません");
    fireEvent.click(link);
    await waitFor(() => {
      expectSheetClosed();
      expect(window.location.hash).toBe("#/tasks/tsk_fedcba9876543210");
    });
  });

  it("今いる画面と同じリンクをサイドバーのシートで押してもシートが閉じる (# が変わらない場合)", async () => {
    window.location.hash = "#/projects/demo";
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const hamburger = document.querySelector("[data-hamburger]");
    if (!hamburger) throw new Error("ハンバーガーがありません");
    fireEvent.click(hamburger);
    const dialog = await waitForDialog();
    const link = dialog.querySelector('a[href="#/projects/demo"]');
    if (!link) throw new Error("シート内にプロジェクトのリンクがありません");
    fireEvent.click(link);
    await waitFor(expectSheetClosed);
    expect(window.location.hash).toBe("#/projects/demo");
  });
  it("同じタスクの入力欄が他にもあっても送信ボタンと同じフォームの返信を送る", async () => {
    const section = document.createElement("section");
    section.innerHTML =
      '<form><textarea data-task-note-input="task-a">別の画面</textarea></form><form><textarea data-task-note-input="task-a">今の返信</textarea><button type="button" data-action="task-note" data-ref="task-a">送る</button></form>';
    document.body.appendChild(section);
    try {
      await act(async () => {
        fireEvent.click(section.querySelector("button") as HTMLButtonElement);
      });
      expect(messages.at(-1)).toEqual({ action: "note", ref: "task-a", text: "今の返信" });
      expect(section.querySelector("textarea")?.value).toBe("別の画面");
    } finally {
      section.remove();
    }
  });

  it("同じタスクをメニューとボタンの両方から済ませても一度だけ送る", async () => {
    const button = document.createElement("button");
    button.dataset.action = "go";
    button.dataset.ref = "same-task";
    document.body.appendChild(button);
    try {
      const count = messages.length;
      await act(async () => {
        requestAction({ action: "go", ref: "same-task", text: "済んだ" });
        fireEvent.click(button);
      });
      expect(messages.slice(count)).toEqual([{ action: "go", ref: "same-task", text: "済んだ" }]);
    } finally {
      button.remove();
    }
  });
});
