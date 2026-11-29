// ブラウザ側 (CN-09, CN-24)。React で描き、/api/snapshot を読み直す (CN-05)。
// CN-14: note は送ったら読み直しを待たずに一覧へ足し、失敗したらその場で失敗と理由を出す。
// CN-23: 開いているものは URL の # に持つ。重ねて開くパネルは shadcn/ui の Sheet (ui.tsx)。
import type {
  ConsoleExecutorDetail,
  ConsoleSnapshot,
  ConsoleTaskDetail,
} from "@quartetto/core/pure/console";
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_ATTACHMENT_BYTES,
  parseRoute,
} from "@quartetto/core/pure/console";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { AppView } from "./ui.js";
import {
  type LocalSendState,
  canAddAttachments,
  fitLongSide,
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

/** CN-26: 画像を長い辺 2048px までに縮め、WebP (品質 0.85) にし、1.5MB を超えたら一段ずつ縮める */
async function processImage(file: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  let { width, height } = fitLongSide(bitmap.width, bitmap.height, 2048);
  try {
    for (let attempt = 0; attempt < 6; attempt++) {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("画像を処理できませんでした");
      ctx.drawImage(bitmap, 0, 0, width, height);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, "image/webp", 0.85),
      );
      if (!blob) throw new Error("画像を変換できませんでした");
      if (blob.size <= MAX_ATTACHMENT_BYTES) return blob;
      width = Math.max(1, Math.round(width * 0.8));
      height = Math.max(1, Math.round(height * 0.8));
    }
    throw new Error("画像が大きすぎます");
  } finally {
    bitmap.close();
  }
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
      const blob = await processImage(file);
      pendingAttachments = [...pendingAttachments, { blob, url: URL.createObjectURL(blob) }];
    }
  } catch (err) {
    local.error = err instanceof Error ? err.message : String(err);
  }
  renderApp();
}

/** CN-14: 送信の直後に一覧へ足し、失敗したらその場で出す */
async function sendNote(text: string): Promise<void> {
  local.error = null;
  local.items = [...local.items, optimisticMessage(text, new Date())];
  const sending = pendingAttachments;
  pendingAttachments = [];
  composerKey += 1;
  renderApp();
  try {
    const attachments = await Promise.all(
      sending.map(async (a) => ({
        mime: a.blob.type || "image/webp",
        data_base64: await blobToBase64(a.blob),
      })),
    );
    await postMessage("note", undefined, text, attachments.length ? attachments : undefined);
    for (const a of sending) URL.revokeObjectURL(a.url);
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
    if (input.value || pendingAttachments.length > 0) {
      void sendNote(input.value);
      input.value = "";
    }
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
