import type {
  ConsoleMemoryItem,
  ConsoleMemoryWaitingItem,
  ConsoleProjectItem,
} from "@quartetto/core/pure/console";
import { ArrowRight, Copy, MoreHorizontal, Plus, Search, Trash2 } from "lucide-react";
import * as React from "react";
import { type CtxMenuItem, CtxTarget, copyWithToast, useCtxMenu } from "./context-menu.js";
import {
  type MemoryFilter,
  groupMemories,
  memoryDate,
  memoryFilterOptions,
  memoryKindLabel,
  memorySourceLabel,
  waitingKindLabel,
} from "./memory-view.js";

function memoryMenuItems(
  memory: ConsoleMemoryItem,
  open: () => void,
  remove: () => void,
): CtxMenuItem[] {
  return [
    { label: "開く", icon: <ArrowRight size={18} />, onSelect: open },
    {
      label: "本文をコピー",
      icon: <Copy size={18} />,
      onSelect: () => copyWithToast(memory.content),
    },
    {
      label: "削除",
      icon: <Trash2 size={18} />,
      danger: true,
      separatorBefore: true,
      onSelect: remove,
    },
  ];
}

/** 修正待ち指示。答えるカードにはせず、送った文と対象の記憶を一覧の行の形で出す */
export function WaitingSection({
  waiting,
  memories,
  onOpen,
  onApplied,
}: {
  onApplied?: (id: string) => Promise<void>;
  waiting: readonly ConsoleMemoryWaitingItem[];
  memories: readonly ConsoleMemoryItem[];
  onOpen: (id: string) => void;
}) {
  const name = "修正待ち";
  const [confirm, setConfirm] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState(false);
  const complete = async (id: string) => {
    if (!onApplied || saving) return;
    setSaving(true);
    setError(false);
    try {
      await onApplied(id);
      setConfirm(null);
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  };
  return (
    <section className="mem-group" aria-label={name} data-memory-waiting>
      <div className="mem-group-head">
        <span className="mem-group-name">{name}</span>
        <span className="mem-group-count">{waiting.length}</span>
      </div>
      {waiting.map((w, i) => {
        const targets = w.memory_ids.flatMap((id) => {
          const m = memories.find((x) => x.id === id);
          return m ? [m] : [];
        });
        const first = targets[0];
        return (
          <div
            key={w.id}
            className={`mem-row${i % 2 === 1 ? " is-tinted" : ""}`}
            data-memory-waiting-row={w.id}
          >
            <button
              type="button"
              className="mem-row-main"
              disabled={!first}
              onClick={() => first && onOpen(first.id)}
            >
              <span className="mem-row-text">{w.instruction ?? w.title}</span>
              <span className="mem-row-meta">
                <span className="mem-row-kind">{waitingKindLabel(w.kind)}</span>
                <span>{memoryDate(w.answered_at)}</span>
                <span>
                  · 対象「{first ? first.content : w.title}」
                  {targets.length > 1 ? ` ほか ${targets.length - 1} 件` : ""}
                </span>
              </span>
            </button>
            {onApplied &&
              (confirm === w.id ? (
                <fieldset className="mem-apply" aria-label="対応済みの確認">
                  <span>本文の修正は済みましたか？</span>
                  <button type="button" disabled={saving} onClick={() => void complete(w.id)}>
                    完了を記録
                  </button>
                  <button type="button" disabled={saving} onClick={() => setConfirm(null)}>
                    戻る
                  </button>
                  {error && (
                    <span role="alert">保存できませんでした。再読み込みして確認してください。</span>
                  )}
                </fieldset>
              ) : (
                <button
                  className="mem-apply"
                  type="button"
                  disabled={saving}
                  onClick={() => {
                    setConfirm(w.id);
                    setError(false);
                  }}
                >
                  対応済みにする
                </button>
              ))}
          </div>
        );
      })}
    </section>
  );
}

export function MemoryList({
  list,
  replaced,
  all,
  projects,
  adding,
  onAddOpen,
  onOpen,
  onDelete,
}: {
  list: readonly ConsoleMemoryItem[];
  /** 並べる形で「置き換え済みも出す」を押したときに足す記憶。空ならそのボタンを出さない */
  replaced: readonly ConsoleMemoryItem[];
  all: readonly ConsoleMemoryItem[];
  projects: readonly ConsoleProjectItem[];
  adding: boolean;
  /** 検索欄の右の「記憶を追加」。null なら出さない */
  onAddOpen: (() => void) | null;
  onOpen: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  const [filter, setFilter] = React.useState<MemoryFilter>({ query: "", place: null, kind: null });
  const [withReplaced, setWithReplaced] = React.useState(false);
  const shown = withReplaced ? [...list, ...replaced] : list;
  const options = memoryFilterOptions(shown, projects);
  const groups = groupMemories(shown, all, projects, filter);
  const menu = useCtxMenu();
  const chip = (label: string, on: boolean, onClick: () => void) => (
    <button
      key={label}
      type="button"
      aria-pressed={on}
      className={`mem-filter${on ? " is-on" : ""}`}
      onClick={onClick}
    >
      {label}
    </button>
  );
  return (
    <>
      <div className="mem-filters">
        <label htmlFor="memory-search" className="sr-only">
          記憶を探す
        </label>
        <div className="mem-search-row">
          <div className="mem-search">
            <Search size={16} strokeWidth={2} />
            <input
              id="memory-search"
              type="search"
              placeholder="言葉で探す"
              value={filter.query}
              onChange={(e) => setFilter({ ...filter, query: e.target.value })}
            />
          </div>
          {onAddOpen ? (
            <button
              type="button"
              className="mem-add-open"
              aria-expanded={adding}
              data-memory-add-open
              onClick={onAddOpen}
            >
              <Plus size={16} strokeWidth={2} />
              記憶を追加
            </button>
          ) : null}
        </div>
        {chip("すべての場所", filter.place === null, () => setFilter({ ...filter, place: null }))}
        {options.places.map((p) =>
          chip(p, filter.place === p, () => setFilter({ ...filter, place: p })),
        )}
        {chip("すべての種類", filter.kind === null, () => setFilter({ ...filter, kind: null }))}
        {options.kinds.map((k) =>
          chip(memoryKindLabel(k), filter.kind === k, () => setFilter({ ...filter, kind: k })),
        )}
        {replaced.length > 0
          ? chip("置き換え済みも出す", withReplaced, () => setWithReplaced((v) => !v))
          : null}
      </div>
      {groups.map((g) => (
        <section key={g.name} className="mem-group" aria-label={g.name}>
          <div className="mem-group-head">
            <span className="mem-group-name">{g.name}</span>
            <span className="mem-group-count">{g.rows.length}</span>
          </div>
          {g.rows.map((row, i) => {
            const m = row.memory;
            const items = memoryMenuItems(
              m,
              () => onOpen(m.id),
              () => onDelete(m.id),
            );
            return (
              <CtxTarget key={m.id} label="記憶のメニュー" excerpt={m.content} items={items}>
                <div
                  className={`mem-row${i % 2 === 1 ? " is-tinted" : ""}${m.status === "superseded" ? " is-replaced" : ""}`}
                >
                  <button
                    type="button"
                    className="mem-row-main"
                    data-memory-row={m.id}
                    onClick={() => onOpen(m.id)}
                  >
                    <span className="mem-row-text">{m.content}</span>
                    <span className="mem-row-meta">
                      <span className="mem-row-kind">{memoryKindLabel(m.kind)}</span>
                      <span>{memoryDate(m.created_at)}</span>
                      <span>· {memorySourceLabel(m.source_kind)}</span>
                      {row.replacedByDate ? (
                        <span>· {row.replacedByDate} の記憶に置き換え</span>
                      ) : null}
                    </span>
                    {m.status === "superseded" && m.change_reason ? (
                      <span className="mem-row-reason" data-memory-reason={m.id}>
                        理由：{m.change_reason}
                      </span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    className="mem-row-more"
                    aria-label="記憶のメニュー"
                    aria-haspopup="menu"
                    onClick={(e) => {
                      const anchor = e.currentTarget as HTMLElement;
                      const rect = anchor.getBoundingClientRect();
                      menu.open({
                        items,
                        label: "記憶のメニュー",
                        excerpt: m.content,
                        x: rect.right - 224,
                        y: rect.bottom,
                        sheet: window.matchMedia?.("(pointer: coarse)").matches ?? false,
                        anchor,
                      });
                    }}
                  >
                    <MoreHorizontal size={18} strokeWidth={1.8} />
                  </button>
                </div>
              </CtxTarget>
            );
          })}
        </section>
      ))}
    </>
  );
}
