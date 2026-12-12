import type { ConsoleProjectItem } from "@quartetto/core/pure/console";
import * as React from "react";
import { showToast } from "./context-menu.js";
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
  onClose,
}: {
  project: ConsoleProjectItem;
  onClose: () => void;
}) {
  const [name, setName] = React.useState(project.display_name ?? "");
  const [emoji, setEmoji] = React.useState(project.emoji ?? "");
  const [custom, setCustom] = React.useState("");
  const nameRef = React.useRef<HTMLInputElement>(null);
  const saveRef = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    nameRef.current?.focus();
    nameRef.current?.select();
  }, []);
  const doSave = () => {
    showToast("保存しました");
    onClose();
  };
  const onEnter = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      saveRef.current?.click();
    }
  };
  return (
    <div className="project-label-wrap">
      <button type="button" className="ctx-backdrop" aria-label="閉じる" onClick={onClose} />
      <div
        className="project-label-dialog"
        // biome-ignore lint/a11y/useSemanticElements: ダイアログは div で組み、Esc はここで受ける
        role="dialog"
        aria-modal="true"
        aria-label="名前と目印"
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          }
        }}
      >
        <div className="ctx-grab pl-grab" aria-hidden="true" />
        <div className="pl-head">
          <ProjectTileMark projectId={project.id} emoji={emoji} />
          <div className="pl-head-main">
            <div className="pl-title">名前と目印</div>
            <div className="pl-sub">
              id {project.id}
              {project.repo ? ` · リポジトリ ${project.repo}` : ""}（どちらも変わりません）
            </div>
          </div>
        </div>
        <label className="pl-field">
          <span className="pl-label">表示名</span>
          <input
            ref={nameRef}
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
              onClick={() => {
                setEmoji("");
                setCustom("");
              }}
            >
              目印を外す
            </button>
          </div>
        </div>
        <div className="pl-actions">
          <span className="spacer" />
          <button type="button" className="pl-cancel" onClick={onClose}>
            やめる
          </button>
          <button
            ref={saveRef}
            type="button"
            className="pl-save"
            data-project-label-save={project.id}
            data-emoji={emoji}
            data-name={name}
            onClick={doSave}
          >
            保存
          </button>
        </div>
      </div>
    </div>
  );
}
