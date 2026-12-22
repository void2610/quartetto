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
  leaseOwner,
} from "@quartetto/core/pure/console";
import type { WorkerInstruction } from "@quartetto/core/pure/worker-instruction";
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
import { FullTextButton } from "./full-text.js";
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

interface TaskEvent extends ConsoleEventItem {
  instruction?: WorkerInstruction;
  recipient?: string;
}

export function taskTimeline(
  events: ConsoleEventItem[],
  instructions: WorkerInstruction[],
  owners: { lease: ConsoleLeaseItem; name: string }[],
): ConsoleEventItem[] {
  // Hub の経過と受け渡しの状態は別々に届く。同じ指示は状態が変わっても一行だけ出す。
  if (!instructions.length) return events;
  const rows: TaskEvent[] = [...events];
  let seq = -2;
  for (const item of instructions) {
    rows.push({
      seq: seq--,
      type: "worker.instruction",
      task_id: item.task_id,
      lease_id: item.lease_id,
      created_at: item.created_at,
      payload: {},
      instruction: item,
      recipient: owners.find((o) => o.lease.id === item.lease_id)?.name,
    });
  }
  return rows.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

function instructionRow(item: WorkerInstruction, name: string): TimelineRow {
  switch (item.state) {
    case "delivered":
      return {
        icon: <Send size={16} />,
        tone: "violet",
        title: `${name} に指示を送信`,
      };
    case "queued":
      return {
        icon: <MessageCircle size={16} />,
        tone: "gray",
        title: item.timing === "after_turn" ? `${name} の次のターン待ち` : `${name} への送信待ち`,
      };
    case "sending":
      return { icon: <Send size={16} />, tone: "blue", title: `${name} に送信中` };
    case "failed":
      return {
        icon: <CircleX size={16} />,
        tone: "red",
        title: `${name} に指示を送れませんでした`,
      };
    case "unknown":
      return {
        icon: <TriangleAlert size={16} />,
        tone: "amber",
        title: `${name} の受領を確認できません`,
      };
  }
}

function InstructionText({ item }: { item: WorkerInstruction }) {
  const [expanded, setExpanded] = React.useState(false);
  const preview = Array.from(item.text.split("\n", 4).slice(0, 3).join("\n"))
    .slice(0, 140)
    .join("");
  return (
    <>
      <p className="tl-desc tl-instruction">
        {expanded || preview === item.text ? item.text : `${preview}…`}
      </p>
      {preview !== item.text ? (
        <FullTextButton expanded={expanded} onToggle={() => setExpanded(!expanded)} />
      ) : null}
      {item.detail ? <p className="tl-desc">{item.detail}</p> : null}
    </>
  );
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

/** 経過の1行。文・アイコン・色は「最近」と同じ describeRecentEvent で作る */
function timelineRow(
  ev: TaskEvent,
  leases: ConsoleLeaseItem[],
  snapshot: ConsoleSnapshot,
  withinTask: boolean,
): TimelineRow {
  if (ev.instruction) {
    const lease = leases.find((l) => l.id === ev.lease_id);
    const name = ev.recipient ?? (lease && leaseOwner(snapshot, lease).name) ?? "担当";
    return instructionRow(ev.instruction, name);
  }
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

function runLabel(type: string, n: number): string {
  if (type === "worker.activity") return `作業の記録 ${n} 件`;
  if (type === "artifact") return `成果物の登録 ${n} 件`;
  return `状態が ${n} 回変わりました`;
}

/** 経過の時系列。artifacts を渡すと finished の行に commit 行を添える */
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
  // 続けて並ぶ同じ種類の記録は1行にまとめ、開くと中身が見える
  const [openRuns, setOpenRuns] = React.useState<ReadonlySet<number>>(new Set());
  const groups = groupTimelineEvents(events);
  let cursor = 0;
  const renderRow = (ev: TaskEvent, i: number) => {
    const row = timelineRow(ev, leases, snapshot, withinTask);
    return (
      <li
        key={ev.instruction ? `instruction-${ev.instruction.request_id}` : ev.seq}
        data-instruction={ev.instruction?.state}
      >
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
          {ev.instruction ? (
            <InstructionText item={ev.instruction} />
          ) : row.desc ? (
            <p className="tl-desc">{row.desc}</p>
          ) : null}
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
                  {runLabel(first.type, runEvents.length)}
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
                        <span>{row.desc ?? row.typeChip ?? row.title}</span>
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
