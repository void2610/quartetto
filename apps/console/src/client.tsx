// ブラウザ側 (CN-09, CN-24)。React で描き、/api/snapshot を読み直す (CN-05)。
// CN-23: 開いているものは URL の # に持つ。重ねて開くパネルは shadcn/ui の Sheet (ui.tsx)。
import type {
  ConsoleAgendaChange,
  ConsoleAgendaListPage,
  ConsoleAgendaListQuery,
  ConsoleAgentDetail,
  ConsoleApiShape,
  ConsoleArtifactPage,
  ConsoleArtifactQuery,
  ConsoleFinishedTasksPage,
  ConsoleHostDetail,
  ConsoleMemoryCreate,
  ConsoleMemoryData,
  ConsoleMemoryReviewAnswer,
  ConsoleOrganizerSettingsResult,
  ConsoleSnapshot,
  ConsoleTaskDetail,
} from "@quartetto/core/pure/console";
import { parseRoute } from "@quartetto/core/pure/console";
import type { InstructionInput, WorkerInstruction } from "@quartetto/core/pure/worker-instruction";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { postJson } from "./console-actions.js";
import { DetailStore } from "./detail-store.js";
import { apiFetch } from "./session.js";
import { AppView } from "./ui.js";
import { isSearchShortcut } from "./view.js";
import "./styles.css";

let refreshedAt: Date | undefined;
let syncError: string | null = null;
let refreshSeq = 0;
let lastSnapshot: ConsoleSnapshot | null = null;
// FIX-60: 詳細は id ごとに覚えておく。読み直しで消さないので画面がスケルトンに戻らない
const taskStore = new DetailStore<ConsoleTaskDetail>();
const agentStore = new DetailStore<ConsoleAgentDetail>();
const hostStore = new DetailStore<ConsoleHostDetail>();
let searchOpen = false;
let sidebarOpen = false;
let panelOpen = false;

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

const saveProjectLabel: ConsoleApiShape["updateProjectLabel"] = async (id, input) => {
  const response = await postJson(`/api/projects/${encodeURIComponent(id)}/label`, input);
  const result = (await response.json()) as { ok: boolean };
  if (result.ok) refreshAll();
  return result;
};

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
  // FIX-60: 詳細は覚えているものをそのまま出す。読み込み中でも詳細があれば
  // AppView はスケルトンにしない (スケルトンは詳細が無い間だけ)
  const route = parseRoute(window.location.hash);
  const detail = currentDetail(route);
  root.render(
    <AppView
      snapshot={lastSnapshot}
      refreshedAt={refreshedAt}
      syncError={syncError}
      onRefresh={refreshAll}
      onAnswerQuestion={(id, updated_at, answer) =>
        submitAction(`/api/agenda/${encodeURIComponent(id)}/answer`, { updated_at, answer })
      }
      onCompleteHumanTask={(id, updated_at) =>
        submitAction(`/api/tasks/${encodeURIComponent(id)}/complete-human`, { updated_at })
      }
      onReopenTask={(id, updated_at) =>
        submitAction(`/api/tasks/${encodeURIComponent(id)}/reopen`, { updated_at })
      }
      now={new Date()}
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
      onLoadFinishedTasksCount={loadFinishedTasksCount}
      onLoadMemory={loadMemory}
      onLoadArtifacts={loadArtifacts}
      onLoadAgenda={loadAgenda}
      onChangeAgenda={changeAgenda}
      onAnswerMemoryReview={answerMemoryReview}
      onMemoryApplied={async (id) => {
        await postJson(`/api/memory-reviews/${encodeURIComponent(id)}/applied`, {});
        refreshAll();
      }}
      onMemoryInstruction={sendMemoryInstruction}
      onAddMemory={addMemory}
      onDeleteMemory={deleteMemory}
      onDreamingRun={runDreaming}
      onOrganizerSettingsSave={saveOrganizerSettings}
      onCancelTask={cancelTask}
      onSaveProjectLabel={saveProjectLabel}
      onSubmitInstruction={submitInstruction}
      sidebarOpen={sidebarOpen}
      panelOpen={panelOpen}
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
  // 通知と手動更新が重なっても遅れて届いた古い一覧には戻さない。
  const seq = ++refreshSeq;
  try {
    const res = await apiFetch("/api/snapshot");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const snapshot = (await res.json()) as ConsoleSnapshot;
    if (seq !== refreshSeq) return;
    lastSnapshot = snapshot;
    refreshedAt = new Date();
    syncError = null;
  } catch (err) {
    if (seq !== refreshSeq) return;
    syncError = err instanceof Error ? err.message : "通信に失敗しました";
    if (!lastSnapshot) {
      root?.render(
        <main className="overview-error" role="alert">
          <h1>稼働状況を読み込めませんでした</h1>
          <p>{syncError}</p>
          <button type="button" onClick={refreshAll}>
            再読み込み
          </button>
        </main>,
      );
      return;
    }
  }
  renderApp();
}

/** FIX-60: snapshot と詳細は同時に取り始める (詳細は refreshAll / loadDetail 側) */
async function refreshAll(): Promise<void> {
  await Promise.all([refresh(), loadDetail()]);
}

async function submitAction(path: string, data: Record<string, unknown>): Promise<void> {
  try {
    await postJson(path, data);
  } finally {
    await refreshAll();
  }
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
  if (target.closest("[data-panel-toggle]")) {
    panelOpen = true;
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
});

// 検索のパレットは ⌘K (Mac) / Ctrl+K で開閉する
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
      const started = Date.now();
      const res = await apiFetch("/api/wait");
      if (res.ok) {
        const body = (await res.json()) as { changed?: boolean };
        // 隠れたタブは読み直さない (D1 の読み取りの枠を食う)。表に出たときに visibilitychange で読む
        const stale = !refreshedAt || Date.now() - refreshedAt.getTime() >= 60_000;
        if (!document.hidden && (body.changed || stale || syncError)) scheduleRefreshAll();
        // 通知先が未設定の環境では応答がすぐ返る。再接続を連打しない。
        if (!body.changed && Date.now() - started < 1000)
          await new Promise((resolve) => setTimeout(resolve, 5_000));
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
