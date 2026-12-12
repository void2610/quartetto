import type {
  ConsoleMemoryCreate,
  ConsoleMemoryItem,
  ConsoleMemoryWaitingItem,
  ConsoleProjectItem,
} from "@quartetto/core/pure/console";
import { RotateCcw, Trash2, X } from "lucide-react";
import * as React from "react";
import { showToast } from "./context-menu.js";
import { errorText, useEscape } from "./memory-hooks.js";
import { MEMORY_ADD_KINDS, memoryDate, memoryKindLabel, memoryScopeLabel } from "./memory-view.js";
import { projectDisplayName } from "./view.js";

/** 記憶を足す1枚。右から出し (スマホは下から)、本文・種類・範囲を選んで足す */
export function MemoryAddPanel({
  projects,
  onClose,
  onAdd,
}: {
  projects: readonly ConsoleProjectItem[];
  onClose: () => void;
  onAdd: (input: ConsoleMemoryCreate) => Promise<void>;
}) {
  const [kind, setKind] = React.useState<ConsoleMemoryCreate["kind"]>("decision");
  const [scope, setScope] = React.useState("global");
  const [text, setText] = React.useState("");
  const [sending, setSending] = React.useState(false);
  useEscape(onClose);
  const places = [
    { key: "global", label: "全体" },
    ...projects.map((p) => ({ key: p.id, label: projectDisplayName(p) })),
  ];
  const send = async () => {
    const content = text.trim();
    if (!content || sending) return;
    setSending(true);
    try {
      await onAdd({ content, kind, scope });
      showToast("記憶を足しました");
    } catch (err) {
      showToast(`足せませんでした（${errorText(err)}）`);
      setSending(false);
    }
  };
  return (
    <div className="mem-detail-wrap">
      <button type="button" className="mem-detail-scrim" aria-label="閉じる" onClick={onClose} />
      {/* biome-ignore lint/a11y/useSemanticElements: 横から出る1枚は aside で組み、開閉は state で持つ */}
      <aside className="mem-detail" role="dialog" aria-label="記憶を足す">
        <form
          className="mem-add"
          data-memory-add
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <div className="mem-detail-top">
            <h2 className="mem-add-title">記憶を足す</h2>
            <span className="mem-spacer" />
            <button
              type="button"
              className="mem-detail-close"
              aria-label="閉じる"
              onClick={onClose}
            >
              <X size={18} strokeWidth={1.8} />
            </button>
          </div>
          <label htmlFor="memory-add-text" className="mem-field">
            <span className="mem-detail-cap">本文</span>
            <textarea
              id="memory-add-text"
              className="mem-textarea"
              rows={5}
              placeholder="例: PR のマージは人間が行う"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          </label>
          <div className="mem-field">
            <span className="mem-detail-cap">種類</span>
            <div className="mem-seg" role="radiogroup" aria-label="種類">
              {MEMORY_ADD_KINDS.map((k) => (
                <button
                  key={k}
                  type="button"
                  // biome-ignore lint/a11y/useSemanticElements: ラジオは手本の形で描くので button で組む
                  role="radio"
                  aria-checked={kind === k}
                  className={`mem-seg-item${kind === k ? " is-on" : ""}`}
                  onClick={() => setKind(k)}
                >
                  {memoryKindLabel(k)}
                </button>
              ))}
            </div>
          </div>
          <div className="mem-field">
            <span className="mem-detail-cap">範囲</span>
            <div className="mem-chips" role="radiogroup" aria-label="範囲">
              {places.map((p) => (
                <button
                  key={p.key}
                  type="button"
                  // biome-ignore lint/a11y/useSemanticElements: ラジオは手本の形で描くので button で組む
                  role="radio"
                  aria-checked={scope === p.key}
                  className={`mem-filter${scope === p.key ? " is-on" : ""}`}
                  onClick={() => setScope(p.key)}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>
          <div className="mem-actions mem-panel-foot">
            <button type="button" className="mem-later" onClick={onClose}>
              やめる
            </button>
            <span className="mem-spacer" />
            <button type="submit" className="mem-decide" data-memory-add-send disabled={sending}>
              足す
            </button>
          </div>
        </form>
      </aside>
    </div>
  );
}

export function MemoryDetail({
  memory,
  all,
  sent,
  projects,
  onClose,
  onDelete,
  onInstruction,
}: {
  memory: ConsoleMemoryItem;
  all: readonly ConsoleMemoryItem[];
  /** この記憶へ送り、整理役がまだ直していない指示 */
  sent: readonly ConsoleMemoryWaitingItem[];
  projects: readonly ConsoleProjectItem[];
  onClose: () => void;
  onDelete: () => void;
  onInstruction: (memoryId: string, text: string) => Promise<void>;
}) {
  const [text, setText] = React.useState("");
  const [sending, setSending] = React.useState(false);
  const old = memory.supersedes ? (all.find((m) => m.id === memory.supersedes) ?? null) : null;
  useEscape(onClose);
  const send = async () => {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    try {
      await onInstruction(memory.id, body);
      setText("");
      showToast("整理役に送りました");
    } catch (err) {
      showToast(`送れませんでした（${errorText(err)}）`);
    } finally {
      setSending(false);
    }
  };
  return (
    <div className="mem-detail-wrap">
      <button type="button" className="mem-detail-scrim" aria-label="閉じる" onClick={onClose} />
      {/* biome-ignore lint/a11y/useSemanticElements: 横から出る1枚は aside で組み、開閉は state で持つ */}
      <aside className="mem-detail" role="dialog" aria-label="記憶を開いたところ">
        <div className="mem-detail-top">
          <span className="mem-chip">{memoryKindLabel(memory.kind)}</span>
          <span className="mem-chip">{memoryScopeLabel(memory.scope, projects)}</span>
          <span className="mem-spacer" />
          <button
            type="button"
            className="mem-detail-delete"
            data-memory-detail-delete
            onClick={onDelete}
          >
            <Trash2 size={16} strokeWidth={1.8} />
            削除
          </button>
          <button type="button" className="mem-detail-close" aria-label="閉じる" onClick={onClose}>
            <X size={18} strokeWidth={1.8} />
          </button>
        </div>
        <p className="mem-detail-text">{memory.content}</p>
        {memory.quote ? (
          <section className="mem-detail-quote" aria-label="元の発言">
            <span className="mem-detail-cap">元の発言 · {memoryDate(memory.created_at)}</span>
            <span className="mem-detail-quote-text">「{memory.quote}」</span>
            <a href="#/conductor">会話で開く</a>
          </section>
        ) : null}
        {old ? (
          <section className="mem-detail-old" aria-label="置き換えの流れ">
            <span className="mem-detail-cap">置き換えた記憶</span>
            <div className="mem-detail-old-box">
              <RotateCcw size={16} strokeWidth={2} />
              <span>
                <span className="mem-detail-old-text">{old.content}</span>
                <span className="mem-detail-old-date">
                  {memoryDate(old.created_at)}
                  {old.status === "superseded" ? " · 置き換え済み" : ""}
                </span>
                {old.change_reason ? (
                  <span className="mem-detail-old-reason" data-memory-detail-reason>
                    理由：{old.change_reason}
                  </span>
                ) : null}
              </span>
            </div>
          </section>
        ) : null}
        {sent.length > 0 ? (
          <section className="mem-detail-sent" aria-label="整理役に送った指示">
            <span className="mem-detail-cap">整理役に送った指示</span>
            {sent.map((w) => (
              <div key={w.id} className="mem-detail-sent-item" data-memory-detail-sent={w.id}>
                <span className="mem-detail-sent-text">{w.instruction ?? w.title}</span>
                <span className="mem-detail-sent-meta">
                  <span className="mem-detail-sent-state">整理役の返事待ち</span>
                  <span>{memoryDate(w.answered_at)}</span>
                </span>
              </div>
            ))}
          </section>
        ) : null}
        <form
          className="mem-instruct"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <label htmlFor="memory-instruction" className="mem-field">
            <span className="mem-detail-cap">この記憶について整理役に指示する</span>
            <textarea
              id="memory-instruction"
              className="mem-textarea"
              rows={3}
              placeholder="例: もう古いので外して / 〇〇の記憶とまとめて"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          </label>
          <div className="mem-instruct-foot">
            <button
              type="submit"
              className="mem-decide"
              data-memory-instruction-send
              disabled={sending}
            >
              整理役に送る
            </button>
          </div>
        </form>
      </aside>
    </div>
  );
}
