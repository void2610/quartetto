// Conductor が qt_exec_status で先に読んだ新しい報告を、見張りの巡回を待たずに記録する。後から記録すると受け取りより後の報告に見え、受け取りのやり直しになる
import type { HubFetch } from "./caps.js";
import { hubPost } from "./hub-client.js";
import { state } from "./state.js";

/** 報告の見分け。全文と成果物・問いまで含め、先頭が同じだけでは同じ報告と読まない */
export function reportKeyOf(
  report:
    | {
        status?: string;
        summary?: string;
        pr?: string | null;
        branch?: string | null;
        questions?: readonly string[] | null;
        artifacts?: readonly { kind?: string | null; ref?: string | null }[] | null;
      }
    | undefined,
): string | undefined {
  if (!report) return undefined;
  const body = JSON.stringify([
    report.status ?? "",
    report.summary ?? "",
    report.pr ?? null,
    report.branch ?? null,
    report.questions ?? [],
    (report.artifacts ?? []).map((a) => [a?.kind ?? null, a?.ref ?? null]),
  ]);
  let hash = 0x811c9dc5;
  for (let i = 0; i < body.length; i++) {
    hash ^= body.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${report.status ?? ""}:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

type ReportLike = {
  status?: string;
  summary?: string;
  artifacts?: readonly { kind?: string | null; ref?: string | null }[] | null;
};

/** worker.status に載せる報告の値。済みには成果物を写し、受け取りの関門が見る物の無い報告 (表だけ・同じコミットだけ) を見直しの起点にしないようにする */
export function reportPayload(
  state: string,
  report: ReportLike | undefined,
): Record<string, unknown> {
  return {
    ...(report?.status ? { report_status: report.status } : {}),
    ...(state === "needs_input" && report?.status === "done" ? { deliverable_missing: true } : {}),
    ...(state === "finished" && report
      ? {
          deliverables: (report.artifacts ?? [])
            .filter((a) => a?.kind && a?.ref)
            .map((a) => ({ kind: a.kind, ref: a.ref })),
        }
      : {}),
  };
}

/** 見張りがまだ記録していない済みの報告なら、Hub に worker.status を足し、見張りの控えも合わせる。記録したら true */
export async function recordReportSeen(
  fetch: HubFetch,
  hubUrl: string,
  lease: { id: string; task_id: string | null },
  status: { state: string; report?: ReportLike; observed_epoch?: number; observed_at?: number },
  now: Date = new Date(),
): Promise<boolean> {
  if (status.state !== "finished") return false;
  const key = reportKeyOf(status.report);
  if (key === undefined) return false;
  const prev = state.execStatusCache[lease.id];
  const epoch = state.leaseEpoch[lease.id] ?? 0;
  if (status.observed_epoch !== undefined && status.observed_epoch < epoch) return false;
  if (
    status.observed_at !== undefined &&
    prev?.observedAt !== undefined &&
    status.observed_at < prev.observedAt &&
    prev.state === "finished"
  ) {
    return false;
  }
  if (prev?.reportKey === key && (prev.state === "finished" || prev.epoch === epoch)) {
    return false;
  }
  const post = (payload: Record<string, unknown>) =>
    hubPost(fetch, hubUrl, "/v1/events", {
      type: "worker.status",
      lease_id: lease.id,
      task_id: lease.task_id,
      payload: { ...payload, source: "mod" },
    });
  // 前の報告から見ていない作業の始まりを、Hub の状態機械がたどれるようにする
  if (prev?.state === "finished") await post({ state: "working" });
  if ((state.leaseEpoch[lease.id] ?? 0) !== epoch) return false;
  await post({ state: "finished", ...reportPayload("finished", status.report) });
  if ((state.leaseEpoch[lease.id] ?? 0) !== epoch) return false;
  state.execStatusCache = {
    ...state.execStatusCache,
    [lease.id]: {
      ...prev,
      state: "finished",
      changes: (prev?.changes ?? 0) + 1,
      since: now.toISOString(),
      reportKey: key,
      observedAt: status.observed_at ?? now.getTime(),
      epoch,
    },
  };
  return true;
}

export function staleObservation(
  id: string,
  status: {
    state: string;
    report?: Parameters<typeof reportKeyOf>[0];
    observed_epoch?: number;
    observed_at?: number;
  },
): boolean {
  const epoch = state.leaseEpoch[id] ?? 0;
  const cached = state.execStatusCache[id];
  if (status.observed_epoch !== undefined && status.observed_epoch < epoch) return true;
  if (
    status.observed_at !== undefined &&
    cached?.observedAt !== undefined &&
    status.observed_at < cached.observedAt
  )
    return true;
  if (status.state !== "finished" || cached?.state !== "working" || cached.epoch !== epoch)
    return false;
  const key = reportKeyOf(status.report);
  return key !== undefined && key === cached.reportKey;
}
