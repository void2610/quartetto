// ブラウザ側 (CN-04)。/api/snapshot を読み、view.ts の描画で差し替える。
// 30秒ごとと、画面に戻ったときに読み直す (CN-05)。
import type { ConsoleSnapshot } from "@quartetto/core/pure/console";
import { renderConsoleHtml } from "./view.js";

async function postMessage(action: string, ref?: string, text?: string): Promise<void> {
  await fetch("/api/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, ref: ref ?? null, text: text ?? null }),
  });
}

async function refresh(): Promise<void> {
  const root = document.getElementById("app");
  if (!root) return;
  const res = await fetch("/api/snapshot");
  if (!res.ok) {
    root.textContent = `読み込めませんでした (${res.status})`;
    return;
  }
  const snapshot = (await res.json()) as ConsoleSnapshot;
  root.innerHTML = renderConsoleHtml(snapshot, new Date());
}

document.addEventListener("click", (event) => {
  const target = event.target as HTMLElement;
  const button = target.closest("button[data-action]") as HTMLElement | null;
  if (!button) return;
  const action = button.dataset.action ?? "";
  const ref = button.dataset.ref ?? "";
  if (action === "answer") {
    void postMessage("answer", ref, button.dataset.text ?? "").then(refresh);
  } else if (action === "answer-input") {
    const input = document.querySelector(
      `input[data-answer-input="${CSS.escape(ref)}"]`,
    ) as HTMLInputElement | null;
    if (input?.value) void postMessage("answer", ref, input.value).then(refresh);
  } else if (action === "go" || action === "stop" || action === "retry") {
    void postMessage(action, ref).then(refresh);
  }
});

const noteForm = document.getElementById("note-form");
noteForm?.addEventListener("submit", (event) => {
  event.preventDefault();
  const input = document.getElementById("note-text") as HTMLInputElement | null;
  if (input?.value) {
    void postMessage("note", undefined, input.value).then(() => {
      input.value = "";
      void refresh();
    });
  }
});

void refresh();
setInterval(() => void refresh(), 30_000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void refresh();
});
