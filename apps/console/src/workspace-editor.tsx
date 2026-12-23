import type { WorkspaceChange } from "@quartetto/core/pure/runner-setup";
import { workspacePath } from "@quartetto/core/pure/workspace-path";
import { Folder } from "lucide-react";
import * as React from "react";
import { postJson } from "./console-actions.js";
import { EditorActions, EditorDialog } from "./editor-controls.js";

export interface FolderEditor {
  name: string;
  project: string | null;
  current: string | null;
  fallback: string;
}

export function WorkspaceEditor({
  host,
  folder,
  close,
  saved,
}: { host: string; folder: FolderEditor | null; close: () => void; saved: () => void }) {
  const input = React.useRef<HTMLInputElement>(null);
  const [lastFolder, setLastFolder] = React.useState(folder);
  const [text, setText] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  React.useEffect(() => {
    if (folder) {
      setLastFolder(folder);
      setText(folder.current ?? folder.fallback);
      setError("");
    }
  }, [folder]);
  // 閉じるアニメーションの間も、編集中の見出しと設定を保つ。
  const view = folder ?? lastFolder;
  const value = workspacePath(text);
  const changed = value !== view?.current && (view?.current !== null || value !== view?.fallback);
  const submit = async (path: string | null) => {
    if (!folder || busy || (!path && (!folder.project || !folder.current))) return;
    setBusy(true);
    setError("");
    const change: WorkspaceChange = {
      host,
      project: folder.project,
      path,
      previous: folder.current,
    };
    try {
      await postJson("/api/runners/workspace", change);
      saved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "フォルダの設定を保存できませんでした");
    } finally {
      setBusy(false);
    }
  };
  return (
    <EditorDialog
      className="runner-dialog"
      open={!!folder}
      busy={busy}
      onClose={close}
      input={input}
      title={view?.project ? "作業フォルダを変更" : "親フォルダを変更"}
      description={
        view?.project
          ? `${host} で ${view.name} を実行するときに使います。`
          : `${host} で作業フォルダを個別に指定していないプロジェクトに適用します。`
      }
      icon={
        <span className="pl-tile">
          <Folder size={23} />
        </span>
      }
    >
      <label className="pl-field">
        <span className="pl-label">フォルダのパス</span>
        <input
          ref={input}
          className="pl-input"
          aria-label="フォルダのパス"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setError("");
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && value && changed)
              void submit(value);
          }}
          autoCapitalize="none"
          spellCheck={false}
          maxLength={1024}
          readOnly={busy}
        />
        <span className="pl-sub">
          {text && !value
            ? "~/ または / から始まるパスを入力してください。.. やシェルの展開記号は使えません。"
            : "既存のファイルは移動しません。保存後にこのマシンで読み書きを確認します。"}
        </span>
      </label>
      {view?.project && view.current && (
        <div className="pl-field">
          <button
            type="button"
            className="pl-clear runner-default"
            disabled={busy}
            onClick={() => void submit(null)}
          >
            個別の指定を解除
          </button>
          <span className="pl-sub">{view.fallback}</span>
        </div>
      )}
      {error && (
        <div role="alert" className="pl-sub runner-error">
          {error}
        </div>
      )}
      <EditorActions
        type="button"
        busy={busy}
        onCancel={close}
        disabled={!value || !changed}
        onClick={() => value && void submit(value)}
      >
        保存
      </EditorActions>
    </EditorDialog>
  );
}
