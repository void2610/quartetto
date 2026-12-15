import {
  INSTRUCTION_MAX_CHARS,
  type InstructionInput,
  type InstructionTiming,
  type WorkerInstruction,
  instructionStateLabel,
} from "@quartetto/core/pure/worker-instruction";
import { ChevronDown, X } from "lucide-react";
import * as React from "react";
import type { AppProps } from "./app-props.js";
import { ComposerRow } from "./conversation-composer.js";
import { DeliveryStateIcon } from "./delivery-state.js";
import { enterKeyAction, formatJst } from "./view.js";

interface InstructionComposerProps {
  leaseId: string;
  taskId: string;
  name: string;
  open: boolean;
  onClose: (id: string, restoreFocus: boolean) => void;
  timing: InstructionTiming;
  instructions: WorkerInstruction[];
  submit: NonNullable<AppProps["onSubmitInstruction"]>;
  onAccepted: (item: WorkerInstruction) => void;
}

export function InstructionComposer({
  leaseId,
  taskId,
  name,
  open,
  onClose,
  timing,
  instructions,
  submit,
  onAccepted,
}: InstructionComposerProps) {
  const panelId = React.useId();
  const input = React.useRef<HTMLTextAreaElement>(null);
  const close = React.useCallback(() => {
    const focused = input.current?.form?.contains(document.activeElement);
    onClose(leaseId, Boolean(focused));
  }, [leaseId, onClose]);
  const attempt = React.useRef<InstructionInput | null>(null);
  const [draft, setDraft] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const text = draft.trim();
  const received =
    attempt.current?.text === text &&
    instructions.some((i) => i.request_id === attempt.current?.request_id);
  React.useEffect(() => {
    const field = input.current;
    const panel = field?.closest(".instruction-fold");
    if (!open || !field || !panel) return;
    field.focus({ preventScroll: true });
    // 画面下端で開いたときや、改行で入力欄が伸びたときも送信ボタンを見える位置に保つ。
    const observer = new ResizeObserver(() => {
      if (document.activeElement === field) panel.scrollIntoView({ block: "nearest" });
    });
    observer.observe(panel);
    return () => observer.disconnect();
  }, [open]);
  React.useEffect(() => {
    if (!busy && received) {
      attempt.current = null;
      setDraft("");
      setError("");
      close();
    }
  }, [received, busy, close]);

  async function send() {
    if (!open || !text || busy || received) return;
    // 応答だけ失った送信をやり直すときは同じ ID で結果を取り直す。
    const request =
      attempt.current?.text === text
        ? attempt.current
        : { request_id: crypto.randomUUID(), task_id: taskId, lease_id: leaseId, text };
    attempt.current = request;
    setBusy(true);
    setError("");
    try {
      const item = await submit(request);
      onAccepted(item);
      attempt.current = null;
      setDraft("");
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : "追加指示を送れませんでした");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="instruction-fold" data-open={open} inert={!open} aria-hidden={!open}>
      <div className="instruction-inner">
        <form
          aria-label={`${name} への追加指示`}
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              close();
            }
          }}
        >
          <div className="owner-heading">
            <span className="section-title">担当に直接指示</span>
            <button
              type="button"
              className="icon-button"
              aria-label="入力欄を閉じる"
              onClick={close}
            >
              <X size={16} />
            </button>
          </div>
          <div className="composer composer-plain">
            <ComposerRow
              type="submit"
              disabled={busy || !text}
              busy={busy}
              aria-label="追加指示を送る"
            >
              <textarea
                ref={input}
                rows={1}
                maxLength={INSTRUCTION_MAX_CHARS}
                value={draft}
                readOnly={busy}
                aria-label={`${name} への指示を書く`}
                aria-describedby={`${panelId}-hint`}
                placeholder="追加の指示を書く"
                onChange={(e) => {
                  setDraft(e.target.value);
                  setError("");
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (
                    enterKeyAction(
                      e.nativeEvent,
                      e.metaKey || e.ctrlKey || !!window.matchMedia?.("(pointer: fine)").matches,
                    ) === "send"
                  ) {
                    e.preventDefault();
                    void send();
                  }
                }}
              />
            </ComposerRow>
          </div>
          <span className="owner-sub" id={`${panelId}-hint`}>
            {timing === "midway"
              ? "作業中の会話に送ります"
              : "今の応答が終わったら同じ会話に送ります"}
          </span>
          {error ? (
            <span role="alert" className="task-note-sent is-failed">
              {error}
            </span>
          ) : null}
        </form>
      </div>
    </div>
  );
}

function InstructionRow({ item, name }: { item: WorkerInstruction; name?: string }) {
  const [expanded, setExpanded] = React.useState(false);
  const label = instructionStateLabel(item);
  const kind =
    item.state === "failed" || item.state === "unknown"
      ? "failed"
      : item.state === "delivered"
        ? "delivered"
        : "sending";
  const preview = Array.from(item.text.split("\n", 4).slice(0, 3).join("\n")).slice(0, 96).join("");
  return (
    <li className="instruction-row">
      <div className="instruction-meta">
        <span className={`instruction-state ${kind}`}>
          <span aria-hidden="true">
            <DeliveryStateIcon kind={kind} label={label} />
          </span>
          {label}
        </span>
        <time dateTime={item.created_at}>{formatJst(item.created_at)}</time>
      </div>
      <div className="instruction-body">
        {name ? <span className="instruction-recipient">{name} へ</span> : null}
        {expanded || preview === item.text ? item.text : `${preview}…`}
      </div>
      {preview !== item.text ? (
        <button
          type="button"
          className="show-full-btn"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "閉じる" : "全文を見る"}
        </button>
      ) : null}
      {item.detail ? <span className="owner-sub">{item.detail}</span> : null}
    </li>
  );
}

export function InstructionHistory({
  items,
  names,
}: {
  items: WorkerInstruction[];
  names: Map<string, string | undefined>;
}) {
  const [expanded, setExpanded] = React.useState(false);
  const row = (item: WorkerInstruction) => (
    <InstructionRow key={item.request_id} item={item} name={names.get(item.lease_id)} />
  );
  return (
    <section
      className="section-card bordered tight instruction-history"
      aria-label="追加指示の履歴"
    >
      <h2 className="section-title">追加指示</h2>
      <ol aria-live="polite">{items.slice(0, 1).map(row)}</ol>
      {items.length > 1 ? (
        <>
          <div
            className="instruction-fold"
            data-open={expanded}
            inert={!expanded}
            aria-hidden={!expanded}
          >
            <div className="instruction-inner">
              <ol>{items.slice(1).map(row)}</ol>
            </div>
          </div>
          <button
            type="button"
            className="show-full-btn"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? "履歴を閉じる" : `以前の指示を表示（${items.length - 1}件）`}
            <ChevronDown size={14} />
          </button>
        </>
      ) : null}
    </section>
  );
}
