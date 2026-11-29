// ブラウザ側 (CN-09, CN-24)。React で描き、/api/snapshot を読み直す (CN-05)。
// CN-14: note は送ったら読み直しを待たずに一覧へ足し、失敗したらその場で失敗と理由を出す。
// CN-23: 開いているものは URL の # に持つ。重ねて開くパネルは shadcn/ui の Sheet (ui.tsx)。
import type {
  ConsoleExecutorDetail,
  ConsoleSnapshot,
  ConsoleTaskDetail,
} from "@quartetto/core/pure/console";
import { MAX_ATTACHMENTS_PER_MESSAGE, parseRoute } from "@quartetto/core/pure/console";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { processImageFile } from "./image.js";
import { AppView } from "./ui.js";
import {
  type LocalSendState,
  canAddAttachments,
  enterKeyAction,
  isSearchShortcut,
  optimisticMessage,
} from "./view.js";
import "./styles.css";

let lastSnapshot: ConsoleSnapshot | null = null;
let taskDetail: ConsoleTaskDetail | null = null;
let executorDetail: ConsoleExecutorDetail | null = null;
let detailLoading = false;
let searchOpen = false;
let sidebarOpen = false;
let panelOpen = false;
let panelHidden = false;
let dropActive = false;
let composerKey = 0;
const local: LocalSendState = { items: [], error: null };

/** CN-26: 送信前の添付。送る前に WebP へ変換した Blob とプレビューの URL を持つ */
interface PendingAttachment {
  blob: Blob;
  url: string;
}
let pendingAttachments: PendingAttachment[] = [];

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
      dropActive={dropActive}
      pendingAttachments={pendingAttachments.map((a) => ({ url: a.url }))}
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

async function postMessage(
  action: string,
  ref?: string,
  text?: string,
  attachments?: { mime: string; data_base64: string }[],
): Promise<void> {
  const res = await fetch("/api/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action,
      ref: ref ?? null,
      text: text ?? null,
      ...(attachments?.length ? { attachments } : {}),
    }),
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
  for (const dropped of local.items.filter((i) => serverTexts.has(i.text))) {
    for (const url of dropped.local_attachment_urls ?? []) URL.revokeObjectURL(url);
  }
  local.items = local.items.filter((i) => !serverTexts.has(i.text));
  renderApp();
  void loadDetail();
}

/** Blob を base64 へ (Hub への添付の形) */
async function blobToBase64(blob: Blob): Promise<string> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < buf.length; i += CHUNK) {
    bin += String.fromCharCode(...buf.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/** CN-26: 選んだ / 貼った画像を添付に足す。最大4枚までで、超えたら足さずに理由を出す */
async function addImageFiles(files: File[]): Promise<void> {
  const images = files.filter((f) => f.type.startsWith("image/"));
  if (images.length === 0) return;
  if (!canAddAttachments(pendingAttachments.length, images.length, MAX_ATTACHMENTS_PER_MESSAGE)) {
    local.error = `画像は ${MAX_ATTACHMENTS_PER_MESSAGE} 枚までです`;
    renderApp();
    return;
  }
  local.error = null;
  try {
    for (const file of images) {
      const blob = await processImageFile(file);
      pendingAttachments = [...pendingAttachments, { blob, url: URL.createObjectURL(blob) }];
    }
  } catch (err) {
    local.error = err instanceof Error ? err.message : String(err);
  }
  renderApp();
}

/** CN-14: 送信の直後に一覧へ足し、失敗したらその場で出す。添付は blob URL のサムネイルで即座に出し、Hub に保存されて読み直されたら Hub の画像に差し替わる */
async function sendNote(text: string): Promise<void> {
  local.error = null;
  const sending = pendingAttachments;
  pendingAttachments = [];
  const item = optimisticMessage(
    text,
    new Date(),
    sending.map((a) => a.url),
  );
  local.items = [...local.items, item];
  composerKey += 1;
  renderApp();
  // FIX-52: 送信のあと入力欄にフォーカスを戻す (描き直し後の textarea を取り直す)
  noteTextarea()?.focus();
  requestAnimationFrame(() => noteTextarea()?.focus());
  try {
    const attachments = await Promise.all(
      sending.map(async (a) => ({
        mime: a.blob.type || "image/webp",
        data_base64: await blobToBase64(a.blob),
      })),
    );
    await postMessage("note", undefined, text, attachments.length ? attachments : undefined);
    void refresh();
  } catch (err) {
    item.send_state = "failed";
    item.send_error = err instanceof Error ? err.message : String(err);
    local.error = item.send_error;
    renderApp();
  }
}

function noteTextarea(): HTMLTextAreaElement | null {
  return document.querySelector("textarea[data-note-text]");
}

document.addEventListener("click", (event) => {
  const target = event.target as HTMLElement;
  // CN-29: 判断のシートを開くカードは React 側で扱うので、パネルの開閉に触れない
  if (target.closest("[data-decision-open]")) return;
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
  const removeTarget = target.closest("[data-remove-attachment]") as HTMLElement | null;
  if (removeTarget) {
    const index = Number(removeTarget.dataset.removeAttachment ?? -1);
    const removed = pendingAttachments[index];
    if (removed) {
      URL.revokeObjectURL(removed.url);
      pendingAttachments = pendingAttachments.filter((_, i) => i !== index);
      renderApp();
    }
    return;
  }
  if (target.closest("[data-send-note]")) {
    const input = noteTextarea();
    if (input && (input.value || pendingAttachments.length > 0)) {
      void sendNote(input.value);
      input.value = "";
    }
    return;
  }
  const labelSave = target.closest("[data-project-label-save]") as HTMLElement | null;
  if (labelSave) {
    // FIX-58: プロジェクトの目印と表示名を保存する。値は保存ボタン自身の data-* から読む
    // (React の onClick でダイアログが閉じたあとでは入力欄がもう無いため)
    const id = labelSave.dataset.projectLabelSave ?? "";
    void fetch(`/api/projects/${encodeURIComponent(id)}/label`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        emoji: labelSave.dataset.emoji || null,
        display_name: labelSave.dataset.name || null,
      }),
    })
      .then(refresh)
      .catch(() => undefined);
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
  } else if (action === "unanswer") {
    // CN-29: 判断の取り消しは Hub の unanswer RPC で行う
    void fetch("/api/unanswer", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ref }),
    })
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

// CN-24 (6): 細かいポインタの端末は Enter で送り Shift+Enter で改行する。変換の確定と粗いポインタでは送らない
document.addEventListener("keydown", (event) => {
  const target = event.target as HTMLElement;
  if (!target.matches?.("textarea[data-note-text]")) return;
  if (enterKeyAction(event, window.matchMedia("(pointer: fine)").matches) !== "send") return;
  event.preventDefault();
  const input = target as HTMLTextAreaElement;
  if (input.value || pendingAttachments.length > 0) {
    void sendNote(input.value);
    input.value = "";
  }
});

// CN-26: ファイルの選択と入力欄への貼り付けで画像を添付する
document.addEventListener("change", (event) => {
  const target = event.target as HTMLInputElement;
  if (!target.matches?.("input[data-attach-input]")) return;
  const files = Array.from(target.files ?? []);
  target.value = "";
  void addImageFiles(files);
});

document.addEventListener("paste", (event) => {
  const target = event.target as HTMLElement;
  if (!target.matches?.("textarea[data-note-text]")) return;
  const files = Array.from(event.clipboardData?.files ?? []);
  if (files.some((f) => f.type.startsWith("image/"))) {
    event.preventDefault();
    void addImageFiles(files);
  }
});

// FIX-52: 中央の列へのドラッグ＆ドロップで画像を添付する (選択や貼り付けと同じ処理に通す)
function setDropActive(next: boolean): void {
  if (dropActive === next) return;
  dropActive = next;
  renderApp();
}

document.addEventListener("dragover", (event) => {
  const target = event.target as HTMLElement;
  if (!target.closest?.("[data-drop-zone]")) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  setDropActive(true);
});

document.addEventListener("dragleave", (event) => {
  const zone = (event.target as HTMLElement).closest?.("[data-drop-zone]");
  if (!zone) return;
  // 列の中の子要素へ移っただけなら消さない
  if (event.relatedTarget instanceof Node && zone.contains(event.relatedTarget)) return;
  setDropActive(false);
});

document.addEventListener("drop", (event) => {
  const target = event.target as HTMLElement;
  if (!target.closest?.("[data-drop-zone]")) return;
  event.preventDefault();
  setDropActive(false);
  const files = Array.from(event.dataTransfer?.files ?? []);
  if (files.length > 0) void addImageFiles(files);
});

document.addEventListener("dragend", () => setDropActive(false));

// CN-27: メニューの「済んだ」など、data-action のボタン経由でない操作を受ける
window.addEventListener("qt-menu-action", (event) => {
  const detail = (event as CustomEvent<{ action: string; ref: string; text?: string }>).detail;
  if (!detail?.action) return;
  void postMessage(detail.action, detail.ref, detail.text)
    .then(refresh)
    .catch(() => undefined);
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

// CN-25: 30秒ごとの読み直しはやめ、Hub の変化を長い待ち受けで待って、変化があればすぐ読み直す
async function watchLoop(): Promise<void> {
  for (;;) {
    try {
      const res = await fetch("/api/wait");
      if (res.ok) {
        const body = (await res.json()) as { changed?: boolean };
        if (body.changed) await refresh();
        // 空 (時間切れ) なら、そのまま待ち直す
      } else {
        await new Promise((resolve) => setTimeout(resolve, 5_000));
      }
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  }
}
void watchLoop();

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void refresh();
});
