import { agentKindLabel, agentPoolId } from "./agent-catalog.js";
import { leaseReleaseReasonText } from "./console-events.js";
import type { ConsoleSnapshot, ConsoleTaskItem } from "./console-types.js";

const waits: Record<string, string> = {
  muse_profile_queue: "前の Muse への送信が終わるのを待っています",
  unity_slots_full: "マシンで動いている Unity が終わるのを待っています",
  workload_memory_full: "マシンのメモリが空くのを待っています",
  project_busy: "同じプロジェクトの作業が終わるのを待っています",
  capacity_exceeded: "同時に動かせる数の空きを待っています",
  pool_paused: "利用枠を一時停止しています",
  agent_disabled: "指定した AI が無効になっています",
  provider_disabled: "指定した提供先が無効になっています",
  host_disabled: "指定したマシンが無効になっています",
  requirements_unmet: "条件に合うマシンがありません",
};

const when = (iso: string) =>
  new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(iso));

function waitText(
  start: NonNullable<ConsoleTaskItem["last_start"]>,
  snapshot: Pick<ConsoleSnapshot, "agents" | "pools">,
) {
  const kind = start.kind ?? "";
  if (start.reason === "usage_exhausted") {
    const agent = snapshot.agents?.find((a) => a.kind === kind);
    const pool = agent && snapshot.pools.find((p) => p.id === agentPoolId(agent));
    const resets = (pool?.usage?.windows ?? [])
      .filter((w) => w.percent_used >= 100 && w.resets_at)
      .map((w) => w.resets_at as string)
      .sort()
      .pop();
    return `${agent?.name ?? agentKindLabel(kind)} の利用枠が上限です${resets ? `。${when(resets)} に戻ります` : ""}`;
  }
  if (start.reason === `no_${kind}_candidate`) return "条件に合うマシンがありません";
  return waits[start.reason ?? ""] ?? "マシンの割り当てを待っています";
}

/** 担当のいないタスクが、始まるのを待っているのか、報告だけで終わったのか、始められなかったのか */
export function taskStartNote(
  task: Pick<ConsoleTaskItem, "status" | "last_start">,
  snapshot: Pick<ConsoleSnapshot, "agents" | "pools">,
): { kind: "waiting" | "reported" | "failed"; label: string; note: string | null } | null {
  const start = task.last_start;
  if (!start) return null;
  if (task.status === "open" && start.status === "queued")
    return { kind: "waiting", label: "開始待ち", note: waitText(start, snapshot) };
  if (task.status !== "interrupted") return null;
  if (start.status === "finished" && start.report_status === "done")
    return { kind: "reported", label: "報告のみ", note: null };
  if (start.status === "failed" && start.reason)
    return { kind: "failed", label: "中断", note: leaseReleaseReasonText(start.reason) };
  return null;
}
