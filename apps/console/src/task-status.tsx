import { type ConsoleTaskItem, taskStatusLabel } from "@quartetto/core/pure/console";
import {
  CircleCheck,
  CircleHelp,
  CirclePause,
  CircleX,
  Eye,
  LoaderCircle,
  Rocket,
} from "lucide-react";
import type * as React from "react";

export function statusIcon(status: string): React.ReactNode {
  switch (status) {
    case "in_progress":
      // FIX-61: 進行中は CN-28 (9) のとおり1回転1秒で回す
      return <LoaderCircle size={16} className="spin" />;
    case "waiting":
      return <CircleHelp size={16} />;
    case "review":
      return <Eye size={16} />;
    case "deploy_waiting":
      return <Rocket size={16} />;
    case "done":
      return <CircleCheck size={16} />;
    case "cancelled":
      return <CircleX size={16} />;
    case "interrupted":
      return <CirclePause size={16} />;
    default:
      return <CircleHelp size={16} />;
  }
}

export function taskLabel(task: ConsoleTaskItem): string {
  const raw = task.data?.label ?? task.data?.tag ?? task.data?.ref;
  return typeof raw === "string" && raw.length > 0 ? raw : task.id.slice(0, 8);
}

export function statusTone(status: string): string {
  switch (status) {
    case "in_progress":
      return "blue";
    case "waiting":
    case "deploy_waiting":
      return "amber";
    case "review":
      return "violet";
    case "done":
      return "green";
    case "interrupted":
      return "red";
    default:
      return "gray";
  }
}

export function StatusChipLg({ status }: { status: string }) {
  const tone = statusTone(status);
  const chipClass =
    tone === "blue"
      ? "chip-blue"
      : tone === "amber"
        ? "chip-amber"
        : tone === "violet"
          ? ""
          : tone === "green"
            ? "chip-green"
            : tone === "red"
              ? "chip-red"
              : "chip-gray";
  const style =
    tone === "violet" ? { background: "var(--violet-bg)", color: "var(--violet)" } : undefined;
  return (
    <span className={`chip chip-lg ${chipClass}`} style={style}>
      <span className="dot" />
      {taskStatusLabel(status)}
    </span>
  );
}
