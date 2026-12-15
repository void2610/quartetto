import { type ConsoleLeaseItem, workerStatusLabel } from "@quartetto/core/pure/console";
import { CircleCheck, CircleX, LoaderCircle, MessageCircle, TriangleAlert } from "lucide-react";
import type * as React from "react";
import { relativeText } from "./view.js";

function workerChip(status: string | null): { tone: string; icon: React.ReactNode; label: string } {
  switch (status) {
    case "working":
      return {
        tone: "chip-blue",
        icon: <LoaderCircle size={12} className="spin" />,
        label: workerStatusLabel("working"),
      };
    case "needs_input":
      return {
        tone: "chip-amber",
        icon: <MessageCircle size={12} />,
        label: workerStatusLabel(status),
      };
    case "finished":
      return {
        tone: "chip-green",
        icon: <CircleCheck size={12} />,
        label: workerStatusLabel(status),
      };
    case "failed":
      return { tone: "chip-red", icon: <CircleX size={12} />, label: workerStatusLabel(status) };
    case "held":
    case "usage_limited":
      return {
        tone: "chip-amber",
        icon: <TriangleAlert size={12} />,
        label: workerStatusLabel(status),
      };
    default:
      return {
        tone: "chip-gray",
        icon: <LoaderCircle size={12} className="spin" />,
        label: status ? workerStatusLabel(status) : "開始",
      };
  }
}

/** 閉じた lease は最後の worker.status に関わらず「閉じた」と出す (回るアイコンで作業中に見せない) */
export function leaseChip(lease: ConsoleLeaseItem): {
  tone: string;
  icon: React.ReactNode;
  label: string;
} {
  if (lease.status === "active") return workerChip(lease.latest_worker_status);
  return { tone: "chip-gray", icon: <CircleCheck size={12} />, label: "閉じた" };
}

/** 動いている Worker の「いまの作業の1行・最後の動き n分前」 */
export function LeaseActivity({ lease, now }: { lease: ConsoleLeaseItem; now: Date }) {
  // 閉じた lease の「いまの作業」は過去の1行なので出さない (担当のチップが「閉じた」と示す)
  if (lease.status !== "active") return null;
  if (!lease.activity_text && !lease.last_activity_at) return null;
  return (
    <div className="lease-activity" data-lease-activity={lease.id}>
      {lease.activity_text ? (
        <span className="lease-activity-text">{lease.activity_text}</span>
      ) : null}
      {lease.last_activity_at ? (
        <span className="lease-activity-time">
          最後の動き {relativeText(lease.last_activity_at, now)}
        </span>
      ) : null}
    </div>
  );
}
