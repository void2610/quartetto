// ブラウザ側。/api/status を読み直して描く。開いている画面は URL の # に持つ
import type { ConsoleStatus } from "@quartetto/core/pure/console";
import { createRoot } from "react-dom/client";
import { AppView } from "./app.js";
import { postJson } from "./console-actions.js";
import { apiFetch } from "./session.js";
import type { SaveProjectLabel } from "./settings.js";
import "./styles.css";
import "./screens.css";

/** Runner は1分ごとに測るので、変化の知らせが無くてもこの間隔で読み直す */
const REFRESH_EVERY_MS = 60_000;

let refreshedAt: Date | undefined;
let syncError: string | null = null;
let refreshSeq = 0;
let latest: ConsoleStatus | null = null;

const rootEl = document.getElementById("app");
const root = rootEl ? createRoot(rootEl) : null;

const saveProjectLabel: SaveProjectLabel = async (id, input) => {
  const response = await postJson(`/api/projects/${encodeURIComponent(id)}/label`, input);
  const result = (await response.json()) as { ok: boolean };
  if (result.ok) void refresh();
  return result;
};

function renderApp(): void {
  if (!root) return;
  if (!latest) {
    if (!syncError) return;
    root.render(
      <main className="load-error" role="alert">
        <h1>Hub の状態を読み込めませんでした</h1>
        <p>{syncError}</p>
        <button type="button" onClick={() => void refresh()}>
          再読み込み
        </button>
      </main>,
    );
    return;
  }
  root.render(
    <AppView
      status={latest}
      route={window.location.hash}
      now={new Date()}
      refreshedAt={refreshedAt}
      syncError={syncError}
      onRefresh={() => void refresh()}
      onSaveProjectLabel={saveProjectLabel}
    />,
  );
}

async function refresh(): Promise<void> {
  // 知らせと手動の更新が重なっても、遅れて届いた古い値には戻さない
  const seq = ++refreshSeq;
  try {
    const res = await apiFetch("/api/status");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const status = (await res.json()) as ConsoleStatus;
    if (seq !== refreshSeq) return;
    latest = status;
    refreshedAt = new Date();
    syncError = null;
  } catch (err) {
    if (seq !== refreshSeq) return;
    syncError = err instanceof Error ? err.message : "通信に失敗しました";
  }
  renderApp();
}

let refreshTimer: ReturnType<typeof setTimeout> | null = null;
/** 変化が続けて来たら 300ms まとめてから1回だけ読み直す */
function scheduleRefresh(): void {
  if (refreshTimer !== null) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void refresh();
  }, 300);
}

window.addEventListener("hashchange", renderApp);
void refresh();

const pause = () => new Promise((resolve) => setTimeout(resolve, 5_000));
async function watchLoop(): Promise<void> {
  for (;;) {
    try {
      const started = Date.now();
      const res = await apiFetch("/api/wait");
      if (!res.ok) {
        await pause();
        continue;
      }
      const { changed } = (await res.json()) as { changed?: boolean };
      const stale = !refreshedAt || Date.now() - refreshedAt.getTime() >= REFRESH_EVERY_MS;
      // 隠れたタブは読み直さない (D1 の読み取りの枠を食う)。表に出たときに読む
      if (!document.hidden && (changed || stale || syncError)) scheduleRefresh();
      // 知らせの届け先が無い環境では応答がすぐ返るので、続けて呼ばない
      if (!changed && Date.now() - started < 1000) await pause();
    } catch {
      await pause();
    }
  }
}
void watchLoop();

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) scheduleRefresh();
});
