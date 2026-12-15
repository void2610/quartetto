// ブラウザ側 (CN-09, CN-24)。React で描き、/api/snapshot を読み直す (CN-05)。
// CN-14: note は送ったら読み直しを待たずに一覧へ足し、失敗したらその場で失敗と理由を出す。
// CN-23: 開いているものは URL の # に持つ。重ねて開くパネルは shadcn/ui の Sheet (ui.tsx)。
import type {
  ConsoleAgendaChange,
  ConsoleAgendaListPage,
  ConsoleAgendaListQuery,
  ConsoleAgentDetail,
  ConsoleArtifactPage,
  ConsoleArtifactQuery,
  ConsoleConversationCursor,
  ConsoleConversationPage,
  ConsoleFinishedTasksPage,
  ConsoleHostDetail,
  ConsoleMemoryCreate,
  ConsoleMemoryData,
  ConsoleMemoryReviewAnswer,
  ConsoleOrganizerSettingsResult,
  ConsoleSnapshot,
  ConsoleTaskDetail,
} from "@quartetto/core/pure/console";
import {
  CONVERSATION_PAGE_SIZE,
  MAX_ATTACHMENTS_PER_MESSAGE,
  parseRoute,
} from "@quartetto/core/pure/console";
import type { InstructionInput, WorkerInstruction } from "@quartetto/core/pure/worker-instruction";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { createActionSender, postJson, readAction } from "./console-actions.js";
import { showToast } from "./context-menu.js";
import { DetailStore } from "./detail-store.js";
import { processImageFile } from "./image.js";
import { apiFetch } from "./session.js";
import { AppView } from "./ui.js";
import {
  type ConductorPowerAction,
  type ConductorPowerPending,
  type LocalSendState,
  canAddAttachments,
  conductorPowerFailureText,
  enterKeyAction,
  isSearchShortcut,
  optimisticMessage,
  settleConductorPower,
} from "./view.js";
import "./styles.css";

let lastSnapshot: ConsoleSnapshot | null = null;
// FIX-60: 詳細は id ごとに覚えておく。読み直しで消さないので画面がスケルトンに戻らない
const taskStore = new DetailStore<ConsoleTaskDetail>();
const agentStore = new DetailStore<ConsoleAgentDetail>();
const hostStore = new DetailStore<ConsoleHostDetail>();
let searchOpen = false;
let sidebarOpen = false;
let panelOpen = false;
let panelHidden = false;
let dropActive = false;
let composerKey = 0;
const local: LocalSendState = { items: [], error: null };
let powerPending: ConductorPowerPending | null = null;
let powerFailure: string | null = null;
let powerTimer: ReturnType<typeof setTimeout> | null = null;

/** CN-26: 送信前の添付。送る前に WebP へ変換した Blob とプレビューの URL を持つ */
interface PendingAttachment {
  blob: Blob;
  url: string;
}
let pendingAttachments: PendingAttachment[] = [];

const rootEl = document.getElementById("app");
const root = rootEl ? createRoot(rootEl) : null;

/** 終わったタスクを Hub から引く。参照を安定させるため renderApp の外に置く */
async function loadFinishedTasks(
  projectId: string | null,
  offset: number,
): Promise<ConsoleFinishedTasksPage> {
  const segment = projectId === null ? "none" : encodeURIComponent(projectId);
  const res = await apiFetch(`/api/projects/${segment}/finished-tasks?limit=20&offset=${offset}`);
  if (!res.ok) throw new Error(`終わったタスクを読み込めませんでした (${res.status})`);
  return (await res.json()) as ConsoleFinishedTasksPage;
}

/** 会話の before より古い1ページを引く */
async function loadOlderConversation(
  before: ConsoleConversationCursor,
): Promise<ConsoleConversationPage> {
  const q = new URLSearchParams({
    created_at: before.created_at,
    id: before.id,
    limit: String(CONVERSATION_PAGE_SIZE),
  });
  const res = await apiFetch(`/api/conversation/before?${q}`);
  if (!res.ok) throw new Error(`古い会話を読み込めませんでした (${res.status})`);
  return (await res.json()) as ConsoleConversationPage;
}

/** 終わったタスクの件数だけを先に引く (見出し用)。limit=0 で行は返らない */
async function loadFinishedTasksCount(projectId: string | null): Promise<number> {
  const segment = projectId === null ? "none" : encodeURIComponent(projectId);
  const res = await apiFetch(`/api/projects/${segment}/finished-tasks?limit=0&offset=0`);
  if (!res.ok) throw new Error(`終わったタスクの件数を読み込めませんでした (${res.status})`);
  const page = (await res.json()) as ConsoleFinishedTasksPage;
  return page.total;
}

/** 成果物の画面の1ページを引く。cursor が無ければ最初のページ (種類ごとの件数つき) */
async function loadArtifacts(query: ConsoleArtifactQuery): Promise<ConsoleArtifactPage> {
  const q = new URLSearchParams({ group: query.group });
  if (query.project_id) q.set("project", query.project_id);
  if (query.cursor) {
    q.set("created_at", query.cursor.created_at);
    q.set("id", query.cursor.id);
  }
  const res = await apiFetch(`/api/artifacts?${q}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as ConsoleArtifactPage;
}

/** 控えの画面の1ページを引く。失敗したら Hub の理由を読んで投げる (画面が1行で出す) */
async function changeAgenda(command: ConsoleAgendaChange) {
  await postJson("/api/agenda", command);
  refreshAll();
}

async function loadAgenda(query: ConsoleAgendaListQuery): Promise<ConsoleAgendaListPage> {
  const q = new URLSearchParams({ status: query.status });
  if (query.cursor) q.set("cursor", query.cursor);
  const res = await apiFetch(`/api/agenda?${q}`);
  if (!res.ok) {
    const parsed = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new Error(parsed?.error?.message ?? `HTTP ${res.status}`);
  }
  return (await res.json()) as ConsoleAgendaListPage;
}

async function loadMemory(): Promise<ConsoleMemoryData> {
  const res = await apiFetch("/api/memory");
  if (!res.ok) throw new Error(`${res.status}`);
  return (await res.json()) as ConsoleMemoryData;
}

async function answerMemoryReview(id: string, answer: ConsoleMemoryReviewAnswer): Promise<void> {
  await postJson(`/api/memory-reviews/${encodeURIComponent(id)}/answer`, answer);
  // 左の一覧の見直しの件数を読み直す
  refreshAll();
}

async function sendMemoryInstruction(memoryId: string, text: string): Promise<void> {
  await postJson(`/api/memories/${encodeURIComponent(memoryId)}/instruction`, { text });
}

async function addMemory(input: ConsoleMemoryCreate): Promise<void> {
  await postJson("/api/memories", input);
}

async function deleteMemory(id: string, keepalive?: boolean): Promise<void> {
  await postJson(`/api/memories/${encodeURIComponent(id)}/delete`, {}, { keepalive });
}

/** 整理役の担当の保存。候補に出ない組の 422 は理由つきの結果で返し、カードが選択を戻す */
async function saveOrganizerSettings(input: {
  agent_id: string | null;
  provider_id: string | null;
  host_id: string | null;
}): Promise<ConsoleOrganizerSettingsResult> {
  const res = await apiFetch("/api/organizer/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = (await res.json().catch(() => null)) as
    | ConsoleOrganizerSettingsResult
    | { error?: { message?: string } }
    | null;
  if (res.ok && body && "ok" in body) return body;
  const message =
    body && "error" in body && typeof body.error === "object" ? body.error?.message : undefined;
  return { ok: false, status: res.status, error: message ?? `HTTP ${res.status}` };
}

/** 「いま整理する」。失敗したら HTTP の状態だけを文言にした Error を投げる (カードが1行で出す) */
async function runDreaming(): Promise<void> {
  const res = await apiFetch("/api/dreaming/run", { method: "POST" });
  if (!res.ok) throw new Error(`${res.status}`);
}

async function cancelTask(id: string, keepalive?: boolean): Promise<void> {
  await postJson(`/api/tasks/${encodeURIComponent(id)}/cancel`, {}, { keepalive });
  // ページを離れる途中の送信では読み直さない
  if (!keepalive) refreshAll();
}

/** 起動・終了を Hub に頼む。結果の到着 (または打ち切り) は renderApp の settleConductorPower で見る */
async function requestConductorPower(action: ConductorPowerAction): Promise<void> {
  powerFailure = null;
  powerPending = { action, at: new Date().toISOString() };
  renderApp();
  // 結果が来ないままでも打ち切りの時刻に画面を描き直す
  if (powerTimer !== null) clearTimeout(powerTimer);
  powerTimer = setTimeout(renderApp, (action === "stop" ? 60 : 180) * 1000 + 1000);
  try {
    const res = await apiFetch("/api/conductor/power", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as {
        error?: string | { message?: string };
      } | null;
      const reason =
        typeof body?.error === "string" ? body.error : (body?.error?.message ?? `${res.status}`);
      powerPending = null;
      powerFailure = conductorPowerFailureText(action, reason);
    }
  } catch (err) {
    powerPending = null;
    powerFailure = conductorPowerFailureText(
      action,
      err instanceof Error ? err.message : String(err),
    );
  }
  renderApp();
}

async function submitInstruction(input: InstructionInput): Promise<WorkerInstruction> {
  try {
    const response = await postJson("/api/worker-instructions", input);
    const item = (await response.json()) as WorkerInstruction;
    if (
      item.request_id !== input.request_id ||
      item.task_id !== input.task_id ||
      item.lease_id !== input.lease_id
    )
      throw new Error("追加指示の受付を確認できませんでした");
    return item;
  } finally {
    // 応答が途切れた場合も Hub に残る受付結果を確認する。
    void loadDetail();
  }
}

function renderApp(): void {
  if (!root || !lastSnapshot) return;
  if (powerPending) {
    const settled = settleConductorPower(
      powerPending,
      lastSnapshot.conductor ?? null,
      lastSnapshot.events,
      new Date(),
    );
    if (settled) {
      powerPending = null;
      powerFailure = settled.failure;
    }
  }
  // FIX-60: 詳細は覚えているものをそのまま出す。読み込み中でも詳細があれば
  // AppView はスケルトンにしない (スケルトンは詳細が無い間だけ)
  const route = parseRoute(window.location.hash);
  const detail = currentDetail(route);
  root.render(
    <AppView
      snapshot={lastSnapshot}
      now={new Date()}
      local={local}
      route={window.location.hash}
      {...detail?.props}
      detailLoading={detail?.loading ?? false}
      searchOpen={searchOpen}
      onSearchOpenChange={(open) => {
        searchOpen = open;
        renderApp();
      }}
      onSearchTasks={async (q) => {
        const res = await apiFetch(`/api/search?q=${encodeURIComponent(q)}`);
        if (!res.ok) throw new Error(`検索に失敗しました (${res.status})`);
        return (await res.json()) as ConsoleSnapshot["tasks"];
      }}
      onLoadFinishedTasks={loadFinishedTasks}
      onLoadOlderConversation={loadOlderConversation}
      onLoadFinishedTasksCount={loadFinishedTasksCount}
      onLoadMemory={loadMemory}
      onLoadArtifacts={loadArtifacts}
      onLoadAgenda={loadAgenda}
      onChangeAgenda={changeAgenda}
      onAnswerMemoryReview={answerMemoryReview}
      onMemoryInstruction={sendMemoryInstruction}
      onAddMemory={addMemory}
      onDeleteMemory={deleteMemory}
      onDreamingRun={runDreaming}
      onOrganizerSettingsSave={saveOrganizerSettings}
      onCancelTask={cancelTask}
      onSubmitInstruction={submitInstruction}
      powerPending={powerPending}
      powerFailure={powerFailure}
      onConductorPower={(action) => void requestConductorPower(action)}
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

function detailFor<D>(store: DetailStore<D>, collection: string, id: string) {
  return {
    data: store.get(id),
    loading: store.isLoading(id),
    load: () =>
      store.load(id, async () => {
        const res = await apiFetch(`/api/${collection}/${encodeURIComponent(id)}`);
        return res.ok ? ((await res.json()) as D) : null;
      }),
  };
}
function currentDetail(route: ReturnType<typeof parseRoute>) {
  switch (route.kind) {
    case "task": {
      const detail = detailFor(taskStore, "tasks", route.taskId);
      return { ...detail, props: { taskDetail: detail.data } };
    }
    case "agent": {
      const detail = detailFor(agentStore, "agents", route.agentId);
      return { ...detail, props: { agentDetail: detail.data } };
    }
    case "host": {
      const detail = detailFor(hostStore, "hosts", route.hostId);
      return { ...detail, props: { hostDetail: detail.data } };
    }
    default:
      return null;
  }
}

/**
 * CN-23: # がタスク / エージェント / 台の詳細なら、その中身を引く。
 * FIX-60: 覚えている詳細は消さない。裏で取り直して、届いたら差し替えるだけ。
 * スケルトンになるのは、その id の詳細をまだ一度も持っていないときだけ。
 */
async function loadDetail(): Promise<void> {
  const detail = currentDetail(parseRoute(window.location.hash));
  if (!detail) return;
  const pending = detail.load();
  renderApp();
  await pending;
  renderApp();
}

async function refresh(): Promise<void> {
  if (!rootEl) return;
  const res = await apiFetch("/api/snapshot");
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
}

/** FIX-60: snapshot と詳細は同時に取り始める (詳細は refreshAll / loadDetail 側) */
function refreshAll(): void {
  void refresh();
  void loadDetail();
}

let refreshTimer: ReturnType<typeof setTimeout> | null = null;
/** FIX-60: 変化が続けて来たら 300ms まとめてから1回だけ読み直す */
function scheduleRefreshAll(): void {
  if (refreshTimer !== null) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    refreshAll();
  }, 300);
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
function sendNote(text: string, ref?: string) {
  local.error = null;
  const sending = ref ? [] : pendingAttachments;
  if (!ref) pendingAttachments = [];
  const item = {
    ...optimisticMessage(
      text,
      new Date(),
      sending.map((a) => a.url),
    ),
    ...(ref ? { ref } : {}),
  };
  local.items = [...local.items, item];
  if (!ref) composerKey += 1;
  renderApp();
  if (!ref) {
    // FIX-52: 送信のあと入力欄にフォーカスを戻す (描き直し後の textarea を取り直す)
    noteTextarea()?.focus();
    requestAnimationFrame(() => noteTextarea()?.focus());
  }
  return sendAction(
    { action: "note", ref, text },
    {
      attachments: sending.length
        ? () =>
            Promise.all(
              sending.map(async (a) => ({
                mime: a.blob.type || "image/webp",
                data_base64: await blobToBase64(a.blob),
              })),
            )
        : undefined,
      failed(error) {
        item.send_state = "failed";
        item.send_error = error;
        local.error = error;
        renderApp();
      },
    },
  );
}

function sendTaskNote(ref: string, input: HTMLTextAreaElement) {
  if (!ref || input.dataset.taskNoteInput !== ref || !input.value.trim()) return;
  const text = input.value;
  input.value = "";
  void sendNote(text, ref);
}

const sendAction = createActionSender(refreshAll, (_command, error) =>
  showToast(`送信できませんでした（${error}）`, "error"),
);

function noteTextarea(): HTMLTextAreaElement | null {
  return document.querySelector("textarea[data-note-text]");
}

document.addEventListener("click", (event) => {
  const target = event.target as HTMLElement;
  // 要対応のシートを開くカードは React 側で扱うので、パネルの開閉に触れない
  if (target.closest("[data-waiting-open]")) return;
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
  // シートは Portal で [data-sidebar] の外に出て、同じ # のリンクでは hashchange も来ないので、ここで両方閉じる
  if (target.closest("[data-sidebar] a, .sidebar-sheet a, .panel-sheet a")) {
    sidebarOpen = false;
    panelOpen = false;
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
    void postJson(`/api/projects/${encodeURIComponent(id)}/label`, {
      emoji: labelSave.dataset.emoji || null,
      display_name: labelSave.dataset.name || null,
    })
      .then(refreshAll)
      .catch((err) =>
        showToast(
          `保存できませんでした（${err instanceof Error ? err.message : String(err)}）`,
          "error",
        ),
      );
    return;
  }
  const button = target.closest("button[data-action]") as HTMLElement | null;
  if (!button) return;
  const action = button.dataset.action ?? "";
  const ref = button.dataset.ref ?? "";
  if (action === "answer-input") {
    const input = document.querySelector<HTMLInputElement>(
      `input[data-answer-input="${CSS.escape(ref)}"]`,
    );
    if (input?.value) void sendAction({ action: "answer", ref, text: input.value });
    return;
  }
  if (action === "task-note") {
    // CN-21: 「返事を書く」はその場の入力欄から note を送る (ref はタスクの id)
    const input = button
      .closest("form")
      ?.querySelector<HTMLTextAreaElement>("textarea[data-task-note-input]");
    if (input) sendTaskNote(ref, input);
    return;
  }
  const command = readAction(button.dataset);
  if (command) void sendAction(command);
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

// 判断待ちのカードの返信欄も会話の入力欄と同じく、細かいポインタの端末は Enter で送る
document.addEventListener("keydown", (event) => {
  const target = event.target as HTMLElement;
  if (!target.matches?.("textarea[data-task-note-input]")) return;
  if (enterKeyAction(event, window.matchMedia("(pointer: fine)").matches) !== "send") return;
  event.preventDefault();
  const input = target as HTMLTextAreaElement;
  const ref = input.dataset.taskNoteInput ?? "";
  sendTaskNote(ref, input);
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
  const command = readAction((event as CustomEvent<unknown>).detail);
  if (command) void sendAction(command);
});

// 検索のパレットは ⌘K (Mac) / Ctrl+K で開閉する (Search.dc.html)
window.addEventListener("keydown", (event) => {
  if (isSearchShortcut(event)) {
    event.preventDefault();
    searchOpen = !searchOpen;
    renderApp();
  }
});

// CN-23: # が変わったら (戻るを含む) その画面を出す。
// FIX-60: snapshot と詳細を同時に取り始める
window.addEventListener("hashchange", () => {
  sidebarOpen = false;
  // メニューの「開く」など # の代入で開いた場合も、シートが出たままにならないよう作業パネルも閉じる
  panelOpen = false;
  renderApp();
  refreshAll();
});

// FIX-60: 最初の読み込みも snapshot と詳細を同時に取り始める
refreshAll();

// CN-25: 30秒ごとの読み直しはやめ、Hub の変化を長い待ち受けで待って、変化があればすぐ読み直す。
// FIX-60: 変化が続けて来たら 300ms まとめて1回だけ読み直す
async function watchLoop(): Promise<void> {
  for (;;) {
    try {
      const res = await apiFetch("/api/wait");
      if (res.ok) {
        const body = (await res.json()) as { changed?: boolean };
        // 隠れたタブは読み直さない (D1 の読み取りの枠を食う)。表に出たときに visibilitychange で読む
        if (body.changed && !document.hidden) scheduleRefreshAll();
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
  if (!document.hidden) scheduleRefreshAll();
});
