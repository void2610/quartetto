import { ArrowUp, ImagePlus, LoaderCircle, X } from "lucide-react";
import * as React from "react";

export function ComposerRow({
  children,
  busy,
  ...button
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { busy?: boolean }) {
  return (
    <div className="composer-row">
      {children}
      <button className="send-button" {...button} aria-busy={busy}>
        {busy ? (
          <LoaderCircle size={18} className="spin" />
        ) : (
          <ArrowUp size={18} strokeWidth={2.2} />
        )}
      </button>
    </div>
  );
}

/** 入力欄 (手本の形)。空のとき送信ボタンは押せない。最大8行まで伸びる */
export function Composer({ attachments = [] }: { attachments?: { url: string }[] }) {
  const [text, setText] = React.useState("");
  const areaRef = React.useRef<HTMLTextAreaElement>(null);
  // CN-27: 「引用して返信」は入力欄に「> 」で始まる引用を入れてフォーカスする
  React.useEffect(() => {
    const onQuote = (e: Event) => {
      const quoted = (e as CustomEvent<string>).detail
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
      setText((prev) => (prev ? `${quoted}\n\n${prev}` : `${quoted}\n`));
      requestAnimationFrame(() => areaRef.current?.focus());
    };
    window.addEventListener("qt-quote", onQuote);
    return () => window.removeEventListener("qt-quote", onQuote);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 高さの調整は入力のたびに行う
  React.useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 8 * 24 + 12)}px`;
  }, [text]);
  return (
    <div className="composer">
      {attachments.length > 0 ? (
        <div className="composer-attachments">
          {attachments.map((a, i) => (
            <span className="composer-thumb" key={a.url}>
              <img src={a.url} alt="添付画像" />
              <button
                type="button"
                className="thumb-remove"
                data-remove-attachment={i}
                aria-label="添付を外す"
              >
                <X size={14} />
              </button>
            </span>
          ))}
        </div>
      ) : null}
      <ComposerRow
        type="button"
        data-send-note
        aria-label="送信"
        disabled={text.trim().length === 0 && attachments.length === 0}
      >
        <label className="attach-button" aria-label="画像を添付">
          <ImagePlus size={20} />
          <input type="file" accept="image/*" multiple hidden data-attach-input />
        </label>
        <textarea
          ref={areaRef}
          data-note-text
          rows={1}
          placeholder="Conductor にメッセージ"
          aria-label="Conductor へのメッセージ"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </ComposerRow>
    </div>
  );
}
