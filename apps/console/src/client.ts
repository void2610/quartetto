// ブラウザ側 (CN-23)。/api/snapshot を読み、view.ts の描画で差し替える。
// 30秒ごとと、画面に戻ったときに読み直す (CN-05)。
// CN-14: note は送ったら読み直しを待たずに一覧へ足し、失敗したらその場で失敗と理由を出す。
// CN-23: 開いているものは URL の # に持ち、読み直しと戻るで保つ。タスクと実行先の詳細は専用の API から引く。
import type {
  ConsoleExecutorDetail,
  ConsoleSnapshot,
  ConsoleTaskDetail,
} from "@quartetto/core/pure/console";
import { parseRoute } from "@quartetto/core/pure/console";
import { type LocalSendState, optimisticMessage, renderConsoleHtml } from "./view.js";

let lastSnapshot: ConsoleSnapshot | null = null;
let taskDetail: ConsoleTaskDetail | null = null;
let executorDetail: ConsoleExecutorDetail | null = null;
let sidebarOpen = false;
const local: LocalSendState = { items: [], error: null };

function render(): void {
  const root = document.getElementById("app");
  if (!root || !lastSnapshot) return;
  root.innerHTML = renderConsoleHtml(lastSnapshot, new Date(), local, {
    route: window.location.hash,
    taskDetail,
    executorDetail,
  });
  const sidebar = root.querySelector("[data-sidebar]");
  if (sidebar && sidebarOpen) sidebar.classList.add("is-open");
}

/** CN-23: # がタスク / 実行先の詳細なら、その中身を引いてから描き直す */
async function loadDetail(): Promise<void> {
  const route = parseRoute(window.location.hash);
  taskDetail = null;
  executorDetail = null;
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
  render();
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
  const root = document.getElementById("app");
  if (!root) return;
  const res = await fetch("/api/snapshot");
  if (!res.ok) {
    root.textContent = `読み込めませんでした (${res.status})`;
    return;
  }
  lastSnapshot = (await res.json()) as ConsoleSnapshot;
  // サーバー側の会話に載った楽観的な1件は二重に出さない
  const serverTexts = new Set(
    (lastSnapshot.conversation ?? []).filter((i) => i.kind === "message").map((i) => i.text),
  );
  local.items = local.items.filter((i) => !serverTexts.has(i.text));
  render();
  void loadDetail();
}

/** CN-14: 送信の直後に一覧へ足し、失敗したらその場で出す */
async function sendNote(text: string): Promise<void> {
  local.error = null;
  local.items = [...local.items, optimisticMessage(text, new Date())];
  render();
  try {
    await postMessage("note", undefined, text);
    void refresh();
  } catch (err) {
    local.error = err instanceof Error ? err.message : String(err);
    render();
  }
}

document.addEventListener("click", (event) => {
  const target = event.target as HTMLElement;
  // CN-23: ハンバーガーでサイドバーを開閉し、項目を選ぶか外側を押すと閉じる
  if (target.closest("[data-hamburger]")) {
    sidebarOpen = !sidebarOpen;
    render();
    return;
  }
  if (target.closest("[data-sidebar] a")) {
    sidebarOpen = false;
    return;
  }
  if (sidebarOpen && !target.closest("[data-sidebar]")) {
    sidebarOpen = false;
    render();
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

// 会話の下の入力欄 (CN-14)。描画のたびに作り直されるため submit は委譲で受ける
document.addEventListener("submit", (event) => {
  const form = (event.target as HTMLElement).closest?.("form[data-note-form]");
  if (!form) return;
  event.preventDefault();
  const input = form.querySelector("input[data-note-text]") as HTMLInputElement | null;
  if (input?.value) void sendNote(input.value);
});

// CN-23: # が変わったら (戻るを含む) その画面を出す
window.addEventListener("hashchange", () => {
  sidebarOpen = false;
  render();
  void loadDetail();
});

void refresh();
setInterval(() => void refresh(), 30_000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void refresh();
});
