import {
  artifactOwnTitle,
  artifactTitle as shownArtifactTitle,
} from "@quartetto/core/pure/artifact-view";
import {
  type ConsoleArtifactItem,
  type ConsoleEventItem,
  type ConsoleLeaseItem,
  type ConsoleSnapshot,
  type RecentEventIcon,
  describeRecentEvent,
} from "@quartetto/core/pure/console";
import {
  Activity,
  ChevronDown,
  ChevronUp,
  CircleCheck,
  CircleX,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  MessageCircle,
  Play,
  Send,
  Square,
  TriangleAlert,
} from "lucide-react";
import * as React from "react";
import { ArtifactLine } from "./artifacts.js";
import { artifactRefLabel, formatHm, groupTimelineEvents } from "./view.js";

function artifactTitle(artifact: ConsoleArtifactItem): string {
  return shownArtifactTitle({ ...artifact, title: artifactOwnTitle(artifact.data) });
}

/** タスクの詳細の成果物の1行。作業カードの行と同じ形で、機械の記録も kind の名前で出す */
export function ArtifactRow({
  artifact,
  snapshot,
  now,
}: { artifact: ConsoleArtifactItem; snapshot: ConsoleSnapshot; now: Date }) {
  const branch = typeof artifact.data?.branch === "string" ? artifact.data.branch : null;
  const project = (snapshot.projects ?? []).find(
    (p) => p.id === artifactProjectId(artifact, snapshot),
  );
  return (
    <ArtifactLine
      artifact={{ ...artifact, title: artifactOwnTitle(artifact.data) }}
      repo={project?.repo ?? null}
      now={now}
      extra={branch}
    />
  );
}

function artifactProjectId(
  artifact: ConsoleArtifactItem,
  snapshot: ConsoleSnapshot,
): string | null {
  const task = snapshot.tasks.find((t) => t.id === artifact.task_id);
  return task?.project_id ?? null;
}

interface TimelineRow {
  icon: React.ReactNode;
  tone: string;
  title: string;
  desc?: string | null;
  typeChip?: string;
}

/** 出来事のアイコン (「最近」と経過で共通) */
export function recentEventIconNode(icon: RecentEventIcon, size = 18): React.ReactNode {
  switch (icon) {
    case "check":
      return <CircleCheck size={size} />;
    case "x":
      return <CircleX size={size} />;
    case "input":
      return <MessageCircle size={size} />;
    case "limit":
      return <TriangleAlert size={size} />;
    case "working":
      // 経過と最近の出来事は過去の記録なので、作業中の出来事も回さない
      return <Activity size={size} />;
    case "start":
      return <Play size={size} />;
    case "release":
      return <Square size={size} />;
    case "repo":
      return <GitBranch size={size} />;
    case "pr":
      return <GitPullRequest size={size} />;
    case "send":
      return <Send size={size} />;
    default:
      return <Activity size={size} />;
  }
}

/** 経過の1行 (Task.dc.html)。文・アイコン・色は「最近」と同じ describeRecentEvent で作る */
function timelineRow(
  ev: ConsoleEventItem,
  leases: ConsoleLeaseItem[],
  snapshot: ConsoleSnapshot,
  withinTask: boolean,
): TimelineRow {
  // 詳細側のリース (解放済みなど) も引けるよう、スナップショットへ足してから引く
  const merged: ConsoleSnapshot = {
    ...snapshot,
    leases: [...leases, ...snapshot.leases.filter((l) => !leases.some((d) => d.id === l.id))],
  };
  const view = describeRecentEvent(ev, merged, { withinTask });
  return {
    icon: recentEventIconNode(view.icon, 16),
    tone: view.tone,
    title: view.title,
    desc: view.desc,
    typeChip: view.title === ev.type ? ev.type : undefined,
  };
}

/** 経過の時系列 (2枚目と3枚目で共通)。artifacts を渡すと finished の行に commit 行を添える */
export function TimelineList({
  events,
  leases,
  snapshot,
  artifacts,
  withinTask = false,
}: {
  withinTask?: boolean;
  events: ConsoleEventItem[];
  leases: ConsoleLeaseItem[];
  snapshot: ConsoleSnapshot;
  artifacts?: ConsoleArtifactItem[];
}) {
  const finishedIdx = events.findIndex((ev) => {
    const p = ev.payload as { status?: unknown; state?: unknown };
    return ev.type === "worker.status" && (p.status === "finished" || p.state === "finished");
  });
  // FIX-61 (17): 状態の行き来は1行にまとめ、開くと中身が見える
  const [openRuns, setOpenRuns] = React.useState<ReadonlySet<number>>(new Set());
  const groups = groupTimelineEvents(events);
  let cursor = 0;
  const renderRow = (ev: ConsoleEventItem, i: number) => {
    const row = timelineRow(ev, leases, snapshot, withinTask);
    return (
      <li key={ev.seq}>
        <div className="tl-rail">
          <span className={`tl-icon tone-${row.tone}`}>{row.icon}</span>
          {i < events.length - 1 ? <span className="tl-line" /> : null}
        </div>
        <div className="tl-body">
          <div className="tl-head">
            {row.typeChip ? (
              <span className="mono-chip mono-chip-sm">{row.typeChip}</span>
            ) : (
              <span className="tl-title">{row.title}</span>
            )}
            <span className="tl-time">{formatHm(ev.created_at)}</span>
          </div>
          {row.desc ? <p className="tl-desc">{row.desc}</p> : null}
          {artifacts && i === finishedIdx
            ? artifacts.map((a) => (
                <div className="commit-row" key={a.id}>
                  <GitCommitHorizontal size={16} style={{ color: "var(--muted)" }} />
                  <span className="ref">{artifactRefLabel(a.kind, a.ref)}</span>
                  <span
                    style={{
                      minWidth: 0,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {artifactTitle(a)}
                  </span>
                </div>
              ))
            : null}
        </div>
      </li>
    );
  };
  return (
    <ol className="timeline">
      {groups.map((g) => {
        if (g.kind === "single") {
          const i = cursor;
          cursor += 1;
          return renderRow(g.event, i);
        }
        const runEvents = g.events;
        const first = runEvents[0];
        const lastEv = runEvents[runEvents.length - 1];
        if (!first || !lastEv) return null;
        const start = cursor;
        cursor += runEvents.length;
        const open = openRuns.has(first.seq);
        const headRow = timelineRow(first, leases, snapshot, withinTask);
        return (
          <li key={`run-${first.seq}`}>
            <div className="tl-rail">
              <span className={`tl-icon tone-${headRow.tone}`}>{headRow.icon}</span>
              {cursor < events.length ? <span className="tl-line" /> : null}
            </div>
            <div className="tl-body">
              <div className="tl-head">
                <button
                  type="button"
                  className="tl-group-toggle"
                  data-timeline-group={first.seq}
                  aria-expanded={open}
                  onClick={() =>
                    setOpenRuns((prev) => {
                      const next = new Set(prev);
                      if (next.has(first.seq)) next.delete(first.seq);
                      else next.add(first.seq);
                      return next;
                    })
                  }
                >
                  状態が {runEvents.length} 回変わりました
                  {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                </button>
                <span className="tl-time">
                  {formatHm(lastEv.created_at)}〜{formatHm(first.created_at)}
                </span>
              </div>
              {open
                ? runEvents.map((ev) => {
                    const row = timelineRow(ev, leases, snapshot, withinTask);
                    return (
                      <div className="tl-subrow" key={ev.seq}>
                        <span>{row.typeChip ?? row.title}</span>
                        <span className="tl-time">{formatHm(ev.created_at)}</span>
                      </div>
                    );
                  })
                : null}
              {artifacts && finishedIdx >= start && finishedIdx < cursor
                ? artifacts.map((a) => (
                    <div className="commit-row" key={a.id}>
                      <GitCommitHorizontal size={16} style={{ color: "var(--muted)" }} />
                      <span className="ref">{artifactRefLabel(a.kind, a.ref)}</span>
                      <span
                        style={{
                          minWidth: 0,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {artifactTitle(a)}
                      </span>
                    </div>
                  ))
                : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
