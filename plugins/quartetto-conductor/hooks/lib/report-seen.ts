// Conductor が qt_exec_status で先に読んだ新しい報告を、見張りの巡回を待たずに記録する。後から記録すると受け取りより後の報告に見え、受け取りのやり直しになる
import type { HubFetch } from "./caps.js";
import { hubPost } from "./hub-client.js";
import { state } from "./state.js";

/** 報告の見分け。状態が finished のままでも、変われば新しい報告として扱う */
export function reportKeyOf(
  report: { status?: string; summary?: string } | undefined,
): string | undefined {
  if (!report) return undefined;
  return `${report.status ?? ""}:${(report.summary ?? "").slice(0, 200)}`;
}

/** 見張りがまだ記録していない済みの報告なら、Hub に worker.status を足し、見張りの控えも合わせる。記録したら true */
export async function recordReportSeen(
  fetch: HubFetch,
  hubUrl: string,
  lease: { id: string; task_id: string | null },
  status: { state: string; report?: { status?: string; summary?: string } },
  now: Date = new Date(),
): Promise<boolean> {
  if (status.state !== "finished") return false;
  const key = reportKeyOf(status.report);
  if (key === undefined) return false;
  const prev = state.execStatusCache[lease.id];
  if (prev?.state === "finished" && prev.reportKey === key) return false;
  const post = (payload: Record<string, unknown>) =>
    hubPost(fetch, hubUrl, "/v1/events", {
      type: "worker.status",
      lease_id: lease.id,
      task_id: lease.task_id,
      payload: { ...payload, source: "mod" },
    });
  // 前の報告から見ていない作業の始まりを、Hub の状態機械がたどれるようにする
  if (prev?.state === "finished") await post({ state: "working" });
  await post({
    state: "finished",
    ...(status.report?.status ? { report_status: status.report.status } : {}),
  });
  state.execStatusCache = {
    ...state.execStatusCache,
    [lease.id]: {
      ...prev,
      state: "finished",
      changes: (prev?.changes ?? 0) + 1,
      since: now.toISOString(),
      reportKey: key,
    },
  };
  return true;
}
