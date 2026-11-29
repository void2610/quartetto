// ブラウザ側 (CN-04)。/api/snapshot を読み、view.ts の描画で差し替える。
// 30秒ごとと、画面に戻ったときに読み直す (CN-05)。
// CN-14: note は送ったら読み直しを待たずに一覧へ足し、失敗したらその場で失敗と理由を出す。
import type { ConsoleSnapshot } from "@quartetto/core/pure/console";
import { type LocalSendState, optimisticMessage, renderConsoleHtml } from "./view.js";

let lastSnapshot: ConsoleSnapshot | null = null;
const local: LocalSendState = { items: [], error: null };

function render(): void {
  const root = document.getElementById("app");
  if (!root || !lastSnapshot) return;
  root.innerHTML = renderConsoleHtml(lastSnapshot, new Date(), local);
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
  } else if (action === "go" || action === "stop" || action === "retry") {
    void postMessage(action, ref)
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

void refresh();
setInterval(() => void refresh(), 30_000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void refresh();
});
