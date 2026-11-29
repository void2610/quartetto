// ブラウザ側 (CN-09, CN-24)。React で描き、/api/snapshot を読み直す (CN-05)。
// CN-14: note は送ったら読み直しを待たずに一覧へ足し、失敗したらその場で失敗と理由を出す。
// CN-23: 開いているものは URL の # に持つ。重ねて開くパネルは shadcn/ui の Sheet (ui.tsx)。
import type {
  ConsoleExecutorDetail,
  ConsoleSnapshot,
  ConsoleTaskDetail,
} from "@quartetto/core/pure/console";
import { parseRoute } from "@quartetto/core/pure/console";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { AppView } from "./ui.js";
import { type LocalSendState, isSearchShortcut, optimisticMessage } from "./view.js";
import "./styles.css";

let lastSnapshot: ConsoleSnapshot | null = null;
let taskDetail: ConsoleTaskDetail | null = null;
let executorDetail: ConsoleExecutorDetail | null = null;
let detailLoading = false;
let searchOpen = false;
let sidebarOpen = false;
let panelOpen = false;
let panelHidden = false;
let composerKey = 0;
const local: LocalSendState = { items: [], error: null };

const rootEl = document.getElementById("app");
const root = rootEl ? createRoot(rootEl) : null;

function renderApp(): void {
  if (!root || !lastSnapshot) return;
  root.render(
    <AppView
      snapshot={lastSnapshot}
      now={new Date()}
      local={local}
      route={window.location.hash}
      taskDetail={taskDetail}
      executorDetail={executorDetail}
      detailLoading={detailLoading}
      searchOpen={searchOpen}
      onSearchOpenChange={(open) => {
        searchOpen = open;
        renderApp();
      }}
      onSearchTasks={async (q) => {
        const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`);
        if (!res.ok) throw new Error(`検索に失敗しました (${res.status})`);
        return (await res.json()) as ConsoleSnapshot["tasks"];
      }}
      sidebarOpen={sidebarOpen}
      panelOpen={panelOpen}
      panelHidden={panelHidden}
      composerKey={composerKey}
      onSidebarOpenChange={(open) => {
        sidebarOpen = open;
        renderApp();
      }}
      onPanelOpenChange={(open) => {
        panelOpen = open;
        renderApp();
      }}
    />,
  );
}

/** CN-23: # がタスク / 実行先の詳細なら、その中身を引いてから描き直す */
async function loadDetail(): Promise<void> {
  const route = parseRoute(window.location.hash);
  taskDetail = null;
  executorDetail = null;
  detailLoading = route.kind === "task" || route.kind === "resource";
  if (detailLoading) renderApp();
  try {
    if (route.kind === "task") {
      const res = await fetch(`/api/tasks/${encodeURIComponent(route.taskId)}`);
      if (res.ok) taskDetail = (await res.json()) as ConsoleTaskDetail;
    } else if (route.kind === "resource") {
      const res = await fetch(`/api/executors/${encodeURIComponent(route.executorId)}`);
      if (res.ok) executorDetail = (await res.json()) as ConsoleExecutorDetail;
    }
  } catch {
    // 詳細が引けなければ snapshot からの描画に任せる
  }
  detailLoading = false;
  renderApp();
}

async function postMessage(action: string, ref?: string, text?: string): Promise<void> {
  const res = await fetch("/api/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, ref: ref ?? null, text: text ?? null }),
  });
  if (!res.ok) {
    let reason = `${res.status}`;
    try {
      const body = (await res.json()) as { error?: { message?: string } };
      if (body.error?.message) reason = body.error.message;
    } catch {
      // 理由が読めなければ状態コードのまま
    }
    throw new Error(reason);
  }
}

async function refresh(): Promise<void> {
  if (!rootEl) return;
  const res = await fetch("/api/snapshot");
  if (!res.ok) {
    rootEl.textContent = `読み込めませんでした (${res.status})`;
    return;
  }
  lastSnapshot = (await res.json()) as ConsoleSnapshot;
  // サーバー側の会話に載った楽観的な1件は二重に出さない
  const serverTexts = new Set(
    (lastSnapshot.conversation ?? []).filter((i) => i.kind === "message").map((i) => i.text),
  );
  local.items = local.items.filter((i) => !serverTexts.has(i.text));
  renderApp();
  void loadDetail();
}

/** CN-14: 送信の直後に一覧へ足し、失敗したらその場で出す */
async function sendNote(text: string): Promise<void> {
  local.error = null;
  local.items = [...local.items, optimisticMessage(text, new Date())];
  composerKey += 1;
  renderApp();
  try {
    await postMessage("note", undefined, text);
    void refresh();
  } catch (err) {
    local.error = err instanceof Error ? err.message : String(err);
    renderApp();
  }
}

function noteTextarea(): HTMLTextAreaElement | null {
  return document.querySelector("textarea[data-note-text]");
}

document.addEventListener("click", (event) => {
  const target = event.target as HTMLElement;
  if (target.closest("[data-search-open]")) {
    searchOpen = true;
    sidebarOpen = false;
    renderApp();
    return;
  }
  // CN-24: ハンバーガーは帯の左端、作業パネルのボタンは帯の右端
  if (target.closest("[data-hamburger]")) {
    sidebarOpen = true;
    renderApp();
    return;
  }
  if (target.closest("[data-panel-toggle]") || target.closest("[data-open-panel]")) {
    if (window.innerWidth >= 1024 && window.location.hash.startsWith("#/conductor")) {
      panelHidden = !panelHidden;
    } else {
      panelHidden = false;
      panelOpen = true;
    }
    renderApp();
    return;
  }
  if (target.closest("[data-panel-close]")) {
    panelOpen = false;
    panelHidden = true;
    renderApp();
    return;
  }
  if (target.closest("[data-sidebar] a")) {
    sidebarOpen = false;
    renderApp();
    return;
  }
  if (target.closest("[data-send-note]")) {
    const input = noteTextarea();
    if (input?.value) {
      void sendNote(input.value);
      input.value = "";
    }
    return;
  }
  const button = target.closest("button[data-action]") as HTMLElement | null;
  if (!button) return;
  const action = button.dataset.action ?? "";
  const ref = button.dataset.ref ?? "";
  if (action === "answer") {
    void postMessage("answer", ref, button.dataset.text ?? "")
      .then(refresh)
      .catch(() => undefined);
  } else if (action === "answer-input") {
    const input = document.querySelector(
      `input[data-answer-input="${CSS.escape(ref)}"]`,
    ) as HTMLInputElement | null;
    if (input?.value)
      void postMessage("answer", ref, input.value)
        .then(refresh)
        .catch(() => undefined);
  } else if (action === "task-note") {
    // CN-21: 「返事を書く」はその場の入力欄から note を送る (ref はタスクの id)
    const input = document.querySelector(
      `input[data-task-note-input="${CSS.escape(ref)}"]`,
    ) as HTMLInputElement | null;
    if (input?.value)
      void postMessage("note", ref, input.value)
        .then(refresh)
        .catch(() => undefined);
  } else if (action === "go" || action === "stop" || action === "retry") {
    void postMessage(action, ref, button.dataset.text)
      .then(refresh)
      .catch(() => undefined);
  }
});

// CN-24: デスクトップは Enter で送り、Shift+Enter で改行する
document.addEventListener("keydown", (event) => {
  const target = event.target as HTMLElement;
  if (!target.matches?.("textarea[data-note-text]")) return;
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    const input = target as HTMLTextAreaElement;
    if (input.value) {
      void sendNote(input.value);
      input.value = "";
    }
  }
});

// 検索のパレットは ⌘K (Mac) / Ctrl+K で開閉する (Search.dc.html)
window.addEventListener("keydown", (event) => {
  if (isSearchShortcut(event)) {
    event.preventDefault();
    searchOpen = !searchOpen;
    renderApp();
  }
});

// CN-23: # が変わったら (戻るを含む) その画面を出す
window.addEventListener("hashchange", () => {
  sidebarOpen = false;
  renderApp();
  void loadDetail();
});

void refresh();
setInterval(() => void refresh(), 30_000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void refresh();
});
