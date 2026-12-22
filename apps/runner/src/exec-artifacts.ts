import { isServiceOnlyUrl, normalizeArtifactKind } from "@quartetto/core/pure/deliverable";
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import type { Caps } from "./caps.js";
import { hubGet, hubPut } from "./hub-client.js";
import { linkReportedVideos, reportKeyOf } from "./report-videos.js";

/** PR-01: EX-05 で確かめた報告の PR を Hub の artifact に結びつける。
 *  webhook の artifact が先にあれば task_id と lease_id を足す */
export async function linkReportedPr(
  caps: Caps,
  hubUrl: string,
  ctx: LeaseWithContext,
  status: { state: string; report?: { pr?: string | null } },
): Promise<void> {
  if (status.state !== "finished" || !status.report?.pr) return;
  const fetch = caps.fetch;
  const ref = status.report.pr;
  await hubPut(fetch, hubUrl, "/v1/artifacts", {
    kind: "pr",
    ref,
    task_id: ctx.lease.task_id,
    lease_id: ctx.lease.id,
  }).catch(() => undefined);
}

/** 報告の成果物のうち人間がブラウザで開ける URL を、タスクの成果物に結ぶ。Console のタスクから途中経過を見られるようにする */
export async function linkReportedArtifacts(
  caps: Caps,
  hubUrl: string,
  ctx: LeaseWithContext,
  status: { state: string; report?: { artifacts?: readonly { kind: string; ref: string }[] } },
): Promise<void> {
  if (status.state !== "finished") return;
  const reported = status.report?.artifacts ?? [];
  const wanted = reported.filter(
    (a) => a.kind !== "pr" && /^https:\/\//.test(a.ref) && !isServiceOnlyUrl(a.ref),
  );
  const hasMedia = reported.some((a) => a.kind === "video" || a.kind === "image");
  const taskId = ctx.lease.task_id;
  if ((wanted.length === 0 && !hasMedia) || !taskId) return;
  const fetch = caps.fetch;
  // 見回りのたびに書き直さないよう、もう結んだものは飛ばす
  const linked = (await hubGet(fetch, hubUrl, "/v1/artifacts", {
    task_id: taskId,
    limit: "200",
  }).catch(() => null)) as {
    items?: {
      kind: string;
      ref: string;
      lease_id?: string | null;
      state?: string | null;
      data?: Record<string, unknown> | null;
    }[];
  } | null;
  if (!linked) return;
  if (hasMedia) {
    await linkReportedVideos(
      caps,
      hubUrl,
      ctx,
      reported,
      linked.items ?? [],
      reportKeyOf(status.report),
    );
  }
  const have = new Set((linked.items ?? []).map((a) => `${a.kind} ${a.ref}`));
  for (const a of wanted) {
    if (have.has(`${normalizeArtifactKind(a.kind, a.ref)} ${a.ref}`)) continue;
    await hubPut(fetch, hubUrl, "/v1/artifacts", {
      kind: a.kind,
      ref: a.ref,
      task_id: taskId,
      lease_id: ctx.lease.id,
    }).catch(() => undefined);
  }
}
