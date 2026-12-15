import { ChevronDown, ChevronUp } from "lucide-react";
import { useState } from "react";
import { Markdown } from "./markdown.js";

export function FullTextButton({
  expanded,
  onToggle,
  taskId,
}: {
  expanded: boolean;
  onToggle: () => void;
  taskId?: string;
}) {
  const Chevron = expanded ? ChevronUp : ChevronDown;
  return (
    <button
      type="button"
      className="show-full-btn"
      data-show-notes={taskId}
      data-show-full={taskId ? undefined : true}
      aria-expanded={expanded}
      onClick={onToggle}
    >
      {expanded ? "閉じる" : "全文を見る"}
      <Chevron size={14} aria-hidden="true" />
    </button>
  );
}

export function FoldedNotes({ taskId, notes }: { taskId: string; notes: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <>
      {expanded ? (
        // CN-28: 全文は高さ (grid-template-rows 0fr→1fr) で開く
        <div className="notes-fold">
          <div className="notes-fold-inner">
            <Markdown>{notes}</Markdown>
          </div>
        </div>
      ) : null}
      <FullTextButton taskId={taskId} expanded={expanded} onToggle={() => setExpanded(!expanded)} />
    </>
  );
}
