import type { ConsoleApiShape, ConsoleProjectItem } from "@quartetto/core/pure/console";
import * as React from "react";
import { showToast } from "./context-menu.js";
import { EditorActions, EditorHeading } from "./editor-controls.js";
import { ProjectTileMark } from "./project-mark.js";

/** FIX-58: 目印の絵文字の候補 (24個、手本 Project.dc.html の値) */
export const PROJECT_EMOJI_CANDIDATES = [
  "🎮",
  "🧪",
  "🌱",
  "🎨",
  "🎻",
  "🛠️",
  "🚀",
  "📦",
  "🎲",
  "🧩",
  "🏰",
  "👻",
  "🔦",
  "🎯",
  "🐉",
  "🦉",
  "📚",
  "🎵",
  "⚙️",
  "🧱",
  "🛰️",
  "🌙",
  "🌸",
  "🔬",
];

/** 文字列の先頭の書記素 (絵文字) を1つだけ取り出す */
export function firstGrapheme(text: string): string {
  const t = text.trim();
  if (!t) return "";
  if (typeof Intl !== "undefined" && "Segmenter" in Intl) {
    const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    for (const part of segmenter.segment(t)) return part.segment;
    return "";
  }
  return [...t][0] ?? "";
}

/** FIX-58: プロジェクトの名前と目印を変える画面。保存の送信は client が data-* から行う */
export function ProjectLabelDialog({
  project,
  onSave,
  onClose,
}: {
  project: ConsoleProjectItem;
  onSave?: ConsoleApiShape["updateProjectLabel"];
  onClose: () => void;
}) {
  const [name, setName] = React.useState(project.display_name ?? "");
  const [emoji, setEmoji] = React.useState(project.emoji ?? "");
  const [custom, setCustom] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const nameRef = React.useRef<HTMLInputElement>(null);
  const saveRef = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    nameRef.current?.focus();
    nameRef.current?.select();
  }, []);
  const close = () => {
    if (!busy) onClose();
  };
  const doSave = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (!onSave) throw new Error("保存先に接続できません");
      const result = await onSave(project.id, { emoji: emoji || null, display_name: name || null });
      if (!result.ok) throw new Error("プロジェクトが見つかりません");
      showToast("保存しました");
      onClose();
    } catch (err) {
      setError(`保存できませんでした（${err instanceof Error ? err.message : String(err)}）`);
    } finally {
      setBusy(false);
    }
  };
  const onEnter = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      saveRef.current?.click();
    }
  };
  return (
    <div className="project-label-wrap">
      <button type="button" className="ctx-backdrop" aria-label="閉じる" onClick={close} />
      <div
        className="project-label-dialog"
        // biome-ignore lint/a11y/useSemanticElements: ダイアログは div で組み、Esc はここで受ける
        role="dialog"
        aria-modal="true"
        aria-label="名前と目印"
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "Escape") {
            e.preventDefault();
            close();
          }
        }}
      >
        <EditorHeading icon={<ProjectTileMark projectId={project.id} emoji={emoji} />}>
          <div className="pl-title">名前と目印</div>
          <div className="pl-sub">
            id {project.id}
            {project.repo ? ` · リポジトリ ${project.repo}` : ""}（どちらも変わりません）
          </div>
        </EditorHeading>
        <label className="pl-field">
          <span className="pl-label">表示名</span>
          <input
            ref={nameRef}
            readOnly={busy}
            className="pl-input"
            data-project-label-name
            value={name}
            maxLength={40}
            placeholder={project.name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={onEnter}
          />
        </label>
        <div className="pl-field">
          <div className="pl-label-row">
            <span className="pl-label">目印</span>
            <span className="pl-hint">ほかの絵文字は下の欄に入れる</span>
          </div>
          <div className="pl-grid" role="radiogroup" aria-label="目印の絵文字">
            {PROJECT_EMOJI_CANDIDATES.map((candidate) => (
              <button
                type="button"
                key={candidate}
                disabled={busy}
                // biome-ignore lint/a11y/useSemanticElements: 絵文字の候補は button で組む
                role="radio"
                aria-checked={emoji === candidate}
                className={`pl-emoji${emoji === candidate ? " selected" : ""}`}
                data-emoji-option={candidate}
                onClick={() => {
                  setEmoji(candidate);
                  setCustom("");
                }}
              >
                {candidate}
              </button>
            ))}
          </div>
          <div className="pl-custom-row">
            <input
              className="pl-input pl-custom"
              data-project-label-custom
              readOnly={busy}
              placeholder="絵文字を1つ入れる"
              value={custom}
              onChange={(e) => {
                const g = firstGrapheme(e.target.value);
                setCustom(g);
                if (g) setEmoji(g);
              }}
              onKeyDown={onEnter}
            />
            <button
              type="button"
              className="pl-clear"
              disabled={busy}
              onClick={() => {
                setEmoji("");
                setCustom("");
              }}
            >
              目印を外す
            </button>
          </div>
        </div>
        {error ? (
          <span role="alert" className="task-note-sent is-failed">
            {error}
          </span>
        ) : null}
        <EditorActions
          busy={busy}
          onCancel={close}
          ref={saveRef}
          type="button"
          data-project-label-save={project.id}
          onClick={() => void doSave()}
        >
          {busy ? "保存中" : "保存"}
        </EditorActions>
      </div>
    </div>
  );
}
