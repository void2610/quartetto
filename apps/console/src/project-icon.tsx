import * as React from "react";
import { EditorActions, EditorDialog } from "./editor-controls.js";
import { ProjectTileMark } from "./project-mark.js";

/** アイコンの絵文字の候補 */
const EMOJI_CANDIDATES =
  "🎮 🧪 🌱 🎨 🎻 🛠️ 🚀 📦 🎲 🧩 🏰 👻 🔦 🎯 🐉 🦉 📚 🎵 ⚙️ 🧱 🛰️ 🌙 🌸 🔬".split(" ");

/** 文字列の先頭の書記素 (絵文字) を1つだけ取り出す */
export function firstGrapheme(text: string): string {
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  for (const part of segmenter.segment(text.trim())) return part.segment;
  return "";
}

/** アイコンを選ぶダイアログ。選んだ結果は、プロジェクトの設定を保存するまで反映しない */
export function IconDialog({
  open,
  projectId,
  emoji,
  onPick,
  onClose,
}: {
  open: boolean;
  projectId: string;
  emoji: string;
  onPick: (emoji: string) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = React.useState(emoji);
  const input = React.useRef<HTMLInputElement>(null);
  React.useEffect(() => {
    if (open) setDraft(emoji);
  }, [open, emoji]);
  const pick = () => {
    onPick(draft);
    onClose();
  };
  return (
    <EditorDialog
      className="project-label-dialog"
      open={open}
      busy={false}
      onClose={onClose}
      input={input}
      icon={<ProjectTileMark projectId={projectId} emoji={draft} />}
      title="アイコンを変更"
      description="一覧や、マシンのメモリの表示に使います。"
    >
      <div className="pl-grid" role="radiogroup" aria-label="アイコンの絵文字">
        {EMOJI_CANDIDATES.map((candidate) => (
          <button
            type="button"
            key={candidate}
            // biome-ignore lint/a11y/useSemanticElements: 絵文字の候補は button で組む
            role="radio"
            aria-checked={draft === candidate}
            className={`pl-emoji${draft === candidate ? " selected" : ""}`}
            onClick={() => setDraft(candidate)}
          >
            {candidate}
          </button>
        ))}
      </div>
      <div className="pl-custom-row">
        <input
          ref={input}
          className="pl-input pl-custom"
          aria-label="絵文字を入力"
          placeholder="絵文字を 1 つ入力"
          value={draft}
          onChange={(e) => setDraft(firstGrapheme(e.target.value))}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) pick();
          }}
        />
        <button type="button" className="pl-clear" onClick={() => setDraft("")}>
          アイコンを削除
        </button>
      </div>
      <EditorActions type="button" onCancel={onClose} disabled={draft === emoji} onClick={pick}>
        変更
      </EditorActions>
    </EditorDialog>
  );
}
