import {
  CONSOLE_MESSAGE_ACTIONS,
  type ConsoleMessageAction,
} from "@quartetto/core/pure/console-conversation";
import { createGoGuard } from "./message-state.js";
import { apiFetch } from "./session.js";
import { notifyTaskResult } from "./task-results.js";

export type ConsoleAction =
  | { action: Exclude<ConsoleMessageAction, "note"> | "unanswer"; ref: string; text?: string }
  | { action: "note"; ref?: string; text: string };
type Attachment = { mime: string; data_base64: string };
interface NoteOptions {
  attachments?: () => Promise<Attachment[]>;
  failed: (error: string) => void;
}

export function requestAction(detail: ConsoleAction) {
  window.dispatchEvent(new CustomEvent<ConsoleAction>("qt-menu-action", { detail }));
}

export function readAction(data: unknown): ConsoleAction | null {
  if (!data || typeof data !== "object") return null;
  const { action, ref, text } = data as Record<string, unknown>;
  if (typeof ref !== "string" || !ref || (text !== undefined && typeof text !== "string"))
    return null;
  if (action === "unanswer") return { action, ref };
  const known = CONSOLE_MESSAGE_ACTIONS.find((a) => a === action);
  if (!known) return null;
  if (known === "note") return text ? { action: known, ref, text } : null;
  return { action: known, ref, text: known === "answer" ? (text ?? "") : text };
}

export async function postJson(
  path: string,
  body: unknown,
  options?: { keepalive?: boolean },
): Promise<Response> {
  const res = await apiFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    keepalive: options?.keepalive ?? false,
  });
  if (!res.ok) {
    const parsed = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new Error(parsed?.error?.message || String(res.status));
  }
  return res;
}

async function submit({ action, ref, text }: ConsoleAction, options?: NoteOptions) {
  // CN-29: 判断の取り消しは Hub の unanswer RPC で行う
  if (action === "unanswer") {
    await postJson("/api/unanswer", { ref });
    return null;
  }
  const attachments = options?.attachments ? await options.attachments() : undefined;
  const response = await postJson("/api/messages", {
    action,
    ref: ref ?? null,
    text: text ?? null,
    ...(attachments?.length ? { attachments } : {}),
  });
  const created = (await response.json().catch(() => null)) as { id?: unknown } | null;
  return typeof created?.id === "string" ? created.id : null;
}

const failedEvent = "qt-action-failed";
export function onActionFailure(handle: (command: ConsoleAction) => void) {
  const listener = (event: Event) => handle((event as CustomEvent<ConsoleAction>).detail);
  window.addEventListener(failedEvent, listener);
  return () => window.removeEventListener(failedEvent, listener);
}

export function createActionSender(
  refresh: () => void,
  report: (command: ConsoleAction, error: string) => void,
) {
  const goGuard = createGoGuard();
  return async (command: ConsoleAction, options?: NoteOptions) => {
    const { action, ref, text } = command;
    // go は反映を待つ間も一度だけ受け付け、失敗したときに再試行を許す
    if (action === "go" && !goGuard.begin(ref)) return;
    function notify(
      state: "sending" | "sent" | "failed",
      error?: string,
      messageId?: string | null,
    ) {
      if (action === "go") notifyTaskResult("go", ref, { state, error });
      if (action === "check" || action === "stop")
        notifyTaskResult("worker", ref, { action, state, error, messageId });
      if (action === "note" && ref && options)
        notifyTaskResult("note", ref, { state, text, error });
    }
    notify("sending");
    let messageId: string | null;
    try {
      messageId = await submit(command, options);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      if (action === "go") goGuard.fail(ref);
      notify("failed", error);
      if (options) options.failed(error);
      else {
        window.dispatchEvent(new CustomEvent<ConsoleAction>(failedEvent, { detail: command }));
        report(command, error);
      }
      return;
    }
    notify("sent", undefined, messageId);
    refresh();
  };
}
