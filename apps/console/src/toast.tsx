import { Check, CircleAlert, Undo2 } from "lucide-react";
import * as React from "react";

interface Toast {
  text: string;
  kind: "success" | "error";
  /** すぐ反映した設定を元に戻す */
  undo?: () => void;
}
const EVENT = "qt-toast";
const send = (detail: Toast) => window.dispatchEvent(new CustomEvent<Toast>(EVENT, { detail }));

export const showToast = (text: string, kind: Toast["kind"] = "success") => send({ text, kind });
export const showUndoToast = (text: string, undo: () => void) =>
  send({ text, kind: "success", undo });

export async function copyWithToast(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    showToast("コピーしました");
  } catch {
    showToast("コピーできませんでした", "error");
  }
}

export function ToastHost() {
  const [toast, setToast] = React.useState<Toast | null>(null);
  React.useEffect(() => {
    const show = (e: Event) => setToast((e as CustomEvent<Toast>).detail);
    window.addEventListener(EVENT, show);
    return () => window.removeEventListener(EVENT, show);
  }, []);
  React.useEffect(() => {
    if (!toast) return;
    const wait = toast.kind === "error" || toast.undo ? 6000 : 1600;
    const timer = window.setTimeout(() => setToast(null), wait);
    return () => window.clearTimeout(timer);
  }, [toast]);
  if (!toast) return null;
  const { undo } = toast;
  return (
    <output className={undo ? "ctx-toast ctx-toast-undo" : "ctx-toast"}>
      {undo ? null : toast.kind === "error" ? <CircleAlert size={16} /> : <Check size={16} />}
      <span>{toast.text}</span>
      {undo ? (
        <button
          type="button"
          className="ctx-toast-undo-btn"
          aria-label="元に戻す"
          title="元に戻す"
          onClick={() => {
            setToast(null);
            undo();
          }}
        >
          <Undo2 size={18} />
        </button>
      ) : null}
    </output>
  );
}
