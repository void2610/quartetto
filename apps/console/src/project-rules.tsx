// Worker への規則の一覧と、規則を複数のプロジェクトに適用するダイアログ
import type { ConsoleProjectItem } from "@quartetto/core/pure/console";
import {
  type SharedRule,
  applySharedRules,
  briefRules,
  requiredLabels,
} from "@quartetto/core/pure/project-setup";
import { GripVertical, ListChecks, Pencil, Plus, Trash2 } from "lucide-react";
import * as React from "react";
import { EditorActions, EditorDialog } from "./editor-controls.js";
import { projectDisplayName, toolLabel } from "./format.js";
import { ProjectMark } from "./project-mark.js";

export const RULE_MAX_LENGTH = 2000;

/** 保存すると規則が変わる、ほかのプロジェクト */
export const ruleTargets = (change: SharedRule, others: ConsoleProjectItem[]) =>
  others.filter((p) => {
    const rules = briefRules(p.config);
    return (
      change.projects.includes(p.id) &&
      applySharedRules(rules, [change]).join("\n") !== rules.join("\n")
    );
  });

const namesText = (projects: ConsoleProjectItem[]) =>
  projects.length > 2 ? `ほか ${projects.length} 件` : projects.map(projectDisplayName).join("・");

/** 並べ替えは、つまみのドラッグか、つまみを選んでの上下キー */
function useSorting(move: (from: number, to: number) => void) {
  const list = React.useRef<HTMLOListElement>(null);
  const latest = React.useRef(move);
  latest.current = move;
  // 動かした行は DOM の中で差し替わり、つまみのポインターキャプチャが外れるので、window で受ける
  const start = (index: number) => (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    let at = index;
    const middle = (i: number) => {
      const box = list.current?.children[i]?.getBoundingClientRect();
      return box ? box.top + box.height / 2 : null;
    };
    const drag = ({ clientY }: PointerEvent) => {
      const above = middle(at - 1);
      const below = middle(at + 1);
      const to =
        above !== null && clientY < above
          ? at - 1
          : below !== null && clientY > below
            ? at + 1
            : at;
      if (to === at) return;
      latest.current(at, to);
      at = to;
    };
    const stop = () => {
      window.removeEventListener("pointermove", drag);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
    };
    window.addEventListener("pointermove", drag);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
  };
  const grip = (index: number, count: number) => ({
    onPointerDown: start(index),
    onKeyDown: (e: React.KeyboardEvent) => {
      const to = e.key === "ArrowUp" ? index - 1 : e.key === "ArrowDown" ? index + 1 : index;
      if (to === index || to < 0 || to >= count) return;
      e.preventDefault();
      move(index, to);
    },
  });
  return { list, grip };
}

export function RuleList({
  rules,
  shared,
  others,
  onMove,
  onEdit,
  onDelete,
}: {
  rules: string[];
  /** 保存するとほかのプロジェクトにも入る変更 */
  shared: SharedRule[];
  others: ConsoleProjectItem[];
  onMove: (from: number, to: number) => void;
  onEdit: (rule: string | null) => void;
  onDelete: (rule: string) => void;
}) {
  const { list, grip } = useSorting(onMove);
  return (
    <>
      {rules.length ? (
        <ol className="rules" ref={list}>
          {rules.map((rule, i) => {
            const pending = shared.find((s) => s.to === rule);
            const targets = pending ? ruleTargets(pending, others) : [];
            const same = others.filter((p) => briefRules(p.config).includes(rule));
            return (
              <li key={rule}>
                <button
                  type="button"
                  className="rule-grip"
                  aria-label={`規則 ${i + 1} の順番を変更（ドラッグ、または上下キー）`}
                  {...grip(i, rules.length)}
                >
                  <GripVertical size={16} />
                </button>
                <em>{i + 1}</em>
                <div>
                  <p>{rule}</p>
                  {targets.length ? (
                    <span className="tag is-pending">
                      保存すると {namesText(targets)} にも反映されます
                    </span>
                  ) : same.length ? (
                    <span className="tag" title={same.map(projectDisplayName).join("・")}>
                      {namesText(same)}と共通
                    </span>
                  ) : null}
                </div>
                <span className="rule-ops">
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`規則 ${i + 1} を編集`}
                    onClick={() => onEdit(rule)}
                  >
                    <Pencil size={16} />
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`規則 ${i + 1} を削除`}
                    onClick={() => onDelete(rule)}
                  >
                    <Trash2 size={16} />
                  </button>
                </span>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="rd-empty">規則はまだありません</p>
      )}
      <div className="sheet-foot">
        <button type="button" className="btn-secondary" onClick={() => onEdit(null)}>
          <Plus size={16} />
          規則を追加
        </button>
      </div>
    </>
  );
}

export function RuleDialog({
  open,
  rule,
  initial,
  project,
  others,
  taken,
  onSave,
  onClose,
}: {
  open: boolean;
  /** 編集する規則。null は新しく足す */
  rule: string | null;
  /** 開いたときに選んでおくプロジェクト */
  initial: string[];
  project: ConsoleProjectItem;
  others: ConsoleProjectItem[];
  /** このプロジェクトに既にある規則 */
  taken: string[];
  onSave: (text: string, projects: string[]) => void;
  onClose: () => void;
}) {
  const input = React.useRef<HTMLTextAreaElement>(null);
  const [text, setText] = React.useState("");
  const [picked, setPicked] = React.useState<string[]>([]);
  // 開いている間に状態が読み直されても、入力を消さない
  // biome-ignore lint/correctness/useExhaustiveDependencies: 開いたときの規則だけで初期化する
  React.useEffect(() => {
    if (!open) return;
    setText(rule ?? "");
    setPicked(initial);
  }, [open, rule]);
  const value = text.trim();
  const duplicate = value !== rule && taken.includes(value);
  const tool = requiredLabels(project.config).find((label) => label.startsWith("tool:"));
  const similar = tool ? others.filter((p) => requiredLabels(p.config).includes(tool)) : [];
  const toggle = (id: string) =>
    setPicked((list) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]));
  return (
    <EditorDialog
      className="rule-dialog"
      open={open}
      busy={false}
      onClose={onClose}
      input={input}
      icon={
        <span className="pl-tile">
          <ListChecks size={23} />
        </span>
      }
      title={rule === null ? "規則を追加" : "規則を編集"}
      description="Worker への指示書の末尾に追加されます。"
    >
      <label className="pl-field">
        <span className="pl-label">内容</span>
        <textarea
          ref={input}
          className="pl-input rule-input"
          aria-label="内容"
          aria-invalid={duplicate}
          rows={4}
          maxLength={RULE_MAX_LENGTH}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        {duplicate ? (
          <span role="alert" className="pl-sub runner-error">
            同じ規則が既にあります
          </span>
        ) : null}
      </label>
      <div className="pl-field">
        <div className="pl-label-row">
          <span className="pl-label">適用するプロジェクト</span>
          {tool && similar.length ? (
            <button
              type="button"
              className="link-button"
              onClick={() =>
                setPicked((list) => [...new Set([...list, ...similar.map((p) => p.id)])])
              }
            >
              {toolLabel(tool)} のプロジェクトをすべて選択
            </button>
          ) : null}
        </div>
        <div className="rule-targets">
          <label>
            <input type="checkbox" checked disabled />
            <ProjectMark project={project} />
            <span>{projectDisplayName(project)}</span>
          </label>
          {others.map((p) => (
            <label key={p.id}>
              <input
                type="checkbox"
                checked={picked.includes(p.id)}
                onChange={() => toggle(p.id)}
              />
              <ProjectMark project={p} />
              <span>{projectDisplayName(p)}</span>
            </label>
          ))}
        </div>
      </div>
      <EditorActions
        type="button"
        onCancel={onClose}
        disabled={!value || duplicate}
        onClick={() => {
          onSave(value, picked);
          onClose();
        }}
      >
        {picked.length ? `${picked.length + 1} 件に適用` : rule === null ? "追加" : "変更"}
      </EditorActions>
    </EditorDialog>
  );
}
