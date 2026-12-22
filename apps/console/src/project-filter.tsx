import type { ConsoleProjectItem } from "@quartetto/core/pure/console";
import { Check, ChevronDown } from "lucide-react";
import type * as React from "react";
import { type CtxMenuItem, isCoarsePointer, useCtxMenu } from "./context-menu.js";
import { projectDisplayName } from "./view.js";

/** 一覧をプロジェクトで絞るボタン。null はすべて */
export function ProjectFilter({
  projects,
  value,
  onChange,
}: {
  projects: readonly ConsoleProjectItem[];
  value: string | null;
  onChange: (id: string | null) => void;
}) {
  const api = useCtxMenu();
  const selected = projects.find((p) => p.id === value);
  const mark = (on: boolean) => (on ? <Check size={18} /> : <span style={{ width: 18 }} />);
  const open = (e: React.MouseEvent<HTMLButtonElement>) => {
    const anchor = e.currentTarget;
    const rect = anchor.getBoundingClientRect();
    const items: CtxMenuItem[] = [
      { label: "すべてのプロジェクト", icon: mark(value === null), onSelect: () => onChange(null) },
      ...projects.map((p) => ({
        label: projectDisplayName(p),
        icon: mark(value === p.id),
        onSelect: () => onChange(p.id),
      })),
    ];
    api.open({
      items,
      label: "プロジェクトで絞る",
      x: rect.left,
      y: rect.bottom,
      sheet: isCoarsePointer(),
      anchor,
    });
  };
  return (
    <button
      type="button"
      className="art-project-chip"
      data-project-filter
      aria-haspopup="menu"
      onClick={open}
    >
      {selected ? projectDisplayName(selected) : "すべてのプロジェクト"}
      <ChevronDown size={14} />
    </button>
  );
}
