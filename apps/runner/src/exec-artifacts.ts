import { isServiceOnlyUrl, normalizeArtifactKind } from "@quartetto/core/pure/deliverable";
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import type { Caps } from "./caps.js";
import { artifactDataWithDeploy, supersedeReplacedCommits } from "./deploy-gate.js";
import { hubGet, hubPost, hubPut } from "./hub-client.js";
import { linkReportedVideos, reportKeyOf } from "./report-videos.js";

/** PR-01: EX-05 で確かめた報告の PR を Hub の artifact に結びつける。
 *  webhook の artifact が先にあれば task_id と lease_id を足し、無いままなら
 *  App の設定漏れを疑って question_to_human を登録する */
export async function linkReportedPr(
  caps: Caps,
  hubUrl: string,
  ctx: LeaseWithContext,
  status: { state: string; report?: { pr?: string | null } },
): Promise<void> {
  if (status.state !== "finished" || !status.report?.pr) return;
  const fetch = caps.fetch;
  const ref = status.report.pr;
  const prs = (await hubGet(fetch, hubUrl, "/v1/prs", { ref }).catch(() => null)) as {
    items?: { ref: string }[];
  } | null;
  if (prs?.items && !prs.items.some((p) => p.ref === ref)) {
    await hubPost(
      fetch,
      hubUrl,
      "/v1/agenda",
      {
        kind: "question_to_human",
        content: `PR ${ref} が Hub に記録されていません。GitHub App の設定 (webhook の配信先と対象リポジトリ) を確認してください`,
        ref: ctx.lease.task_id ?? ref,
        options: ["GitHub App の設定を確認しました", "この PR は連携の対象外です"],
      },
      `missing-pr:${ctx.lease.id}:${reportKeyOf({ pr: ref })}`,
    ).catch(() => undefined);
  }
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
  const have = new Map((linked.items ?? []).map((a) => [`${a.kind} ${a.ref}`, a]));
  const registeredCommits: string[] = [];
  for (const a of wanted) {
    const kind = normalizeArtifactKind(a.kind, a.ref);
    const existing = have.get(`${kind} ${a.ref}`);
    // もう結んであるものは飛ばす。ただし面の判定の無いコミットは、判定を付けて上書き登録する
    if (existing && (kind !== "commit" || existing.data?.deploy)) {
      if (kind === "commit") registeredCommits.push(a.ref);
      continue;
    }
    const data = await artifactDataWithDeploy(
      caps.processRun,
      caps.repositoryRoot?.() ?? null,
      a.kind,
      a.ref,
      undefined,
      { fetch: caps.fetch, url: hubUrl },
    );
    if (existing && !data) continue;
    const ok = await hubPut(fetch, hubUrl, "/v1/artifacts", {
      kind: a.kind,
      ref: a.ref,
      task_id: taskId,
      lease_id: ctx.lease.id,
      ...(data ? { data } : {}),
    }).then(
      () => true,
      () => false,
    );
    if (ok && kind === "commit") registeredCommits.push(a.ref);
  }
  await supersedeReplacedCommits(
    caps.processRun,
    caps.repositoryRoot?.() ?? null,
    { fetch: caps.fetch, url: hubUrl },
    ctx.lease.id,
    taskId,
    registeredCommits,
    linked.items ?? [],
  );
}
