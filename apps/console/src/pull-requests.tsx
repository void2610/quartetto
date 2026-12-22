import { type ConsolePrItem, type ConsoleSnapshot, routeHash } from "@quartetto/core/pure/console";
import { PR_REVIEW_LABELS, type PrReviewStatus } from "@quartetto/core/pure/pr-review";
import {
  ArrowRight,
  CircleCheck,
  CircleDashed,
  CircleMinus,
  CircleX,
  Clock,
  Copy,
  ExternalLink,
  GitPullRequest,
  MessageCircleWarning,
} from "lucide-react";
import type * as React from "react";
import { type CtxMenuItem, CtxTarget, NavMoreButton, copyWithToast } from "./context-menu.js";
import { ProjectMark } from "./project-mark.js";
import { prNumber, prUrl, projectDisplayName, relativeText } from "./view.js";

const LOOK: Record<PrReviewStatus, { tone: string; icon: React.ReactNode }> = {
  ok: { tone: "green", icon: <CircleCheck size={12} /> },
  running: { tone: "blue", icon: <Clock size={12} /> },
  changes: { tone: "amber", icon: <MessageCircleWarning size={12} /> },
  fail: { tone: "red", icon: <CircleX size={12} /> },
  draft: { tone: "gray", icon: <CircleDashed size={12} /> },
  none: { tone: "gray", icon: <CircleMinus size={12} /> },
};

export function PrStatusChip({ status }: { status: PrReviewStatus }) {
  const { tone, icon } = LOOK[status];
  return (
    <span className={`ov-state chip chip-${tone}`}>
      {icon}
      {PR_REVIEW_LABELS[status]}
    </span>
  );
}

function menuItems(pr: ConsolePrItem, url: string | null): CtxMenuItem[] {
  const items: CtxMenuItem[] = [];
  if (url)
    items.push({
      label: "PR を開く",
      icon: <GitPullRequest size={18} />,
      onSelect: () => {
        window.open(url, "_blank", "noopener");
      },
    });
  if (pr.task_id) {
    const href = routeHash({ kind: "task", taskId: pr.task_id });
    items.push({
      label: "タスクを開く",
      icon: <ArrowRight size={18} />,
      onSelect: () => {
        window.location.hash = href;
      },
    });
  }
  if (url)
    items.push({
      label: "URL をコピー",
      icon: <Copy size={18} />,
      onSelect: () => copyWithToast(url),
    });
  return items;
}

/** 開いている PR の1行。押すと GitHub で開く */
export function PrItem({
  pr,
  status,
  snapshot,
  now,
  grouped = false,
  hideProject = false,
}: {
  pr: ConsolePrItem;
  status: PrReviewStatus;
  snapshot: ConsoleSnapshot;
  now: Date;
  /** 見出しが同じ状態を言っている行では、状態を省く */
  grouped?: boolean;
  hideProject?: boolean;
}) {
  const url = pr.url ?? prUrl(pr.ref);
  const num = prNumber(pr.ref);
  const title = pr.title ?? pr.task_title ?? pr.ref;
  const project = snapshot.projects.find((p) => p.id === pr.project_id);
  const items = menuItems(pr, url);
  const meta = [
    hideProject ? null : project ? projectDisplayName(project) : (pr.project_repo ?? null),
    num ? `#${num}` : pr.ref,
  ].filter(Boolean);
  const body = (
    <>
      <span className="ov-copy">
        <b>
          {title}
          {url ? <ExternalLink size={12} aria-hidden="true" /> : null}
        </b>
        <small>
          {hideProject || !pr.project_id ? null : (
            <ProjectMark project={project} seed={pr.project_id} />
          )}
          {meta.join(" · ")}
          <span className="ov-when"> · {relativeText(pr.updated_at, now)}</span>
        </small>
      </span>
      {grouped ? null : <PrStatusChip status={status} />}
      <time dateTime={pr.updated_at}>{relativeText(pr.updated_at, now)}</time>
    </>
  );
  return (
    <CtxTarget label="PR のメニュー" excerpt={title} items={items}>
      <div className="ov-item" data-review-row={status}>
        {url ? (
          <a
            className="ov-task"
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`PR #${num ?? pr.ref} ${title}（${PR_REVIEW_LABELS[status]}）を GitHub で開く`}
          >
            {body}
          </a>
        ) : (
          <span className="ov-task">{body}</span>
        )}
        <NavMoreButton label="PR のメニュー" items={items} />
      </div>
    </CtxTarget>
  );
}
