import { activityLine } from "@quartetto/core/pure/console";
import { deliverableUrls } from "@quartetto/core/pure/deliverable";
import { NO_REPORT_MESSAGE } from "./adapters/verify.js";
import type { Caps } from "./caps.js";
import { artifactDataWithDeploy, supersedeReplacedCommits } from "./deploy-gate.js";
import { hubPatch, hubPut } from "./hub-client.js";
import { reportKeyOf } from "./report-seen.js";
import { state } from "./state.js";
import type { ActiveLease, ObservedWorker, WakeContext } from "./wake-context.js";
import { forgetSeen } from "./wake-queue.js";
import type { makeWatch } from "./wake-stall.js";
import { recoveryFor } from "./worker-recovery.js";

export interface LeaseActivity {
  activity_text: string | null;
  last_activity_at: string | null;
}

/**
 * status から Hub へ送る「いまの作業の1行・最後の動き」を決める。
 * - 作業の1行: working のときだけ note から作る (Muse はスレッドの最後の発言、claude-local は最新の発言)。
 *   note が無いときは前回の1行を保つ (消さない)。
 * - 最後の動き: アダプターが last_activity_at を返せばそれ。無くて1行が変わったら、いま変わったとみなす。
 *   muse の停滞検知が持つ since (中身が変わらなくなった時刻) があればそれを優先する。
 */
export function leaseActivityFor(
  status: { state: string; note?: string; last_activity_at?: string },
  prev: { activityText?: string; lastActivityAt?: string } | undefined,
  now: Date,
  stallSince?: string,
): LeaseActivity {
  const line = status.state === "working" ? activityLine(status.note) : null;
  const activity_text = line ?? prev?.activityText ?? null;
  let last_activity_at: string | null = status.last_activity_at ?? stallSince ?? null;
  if (!last_activity_at && line && line !== prev?.activityText) {
    last_activity_at = now.toISOString();
  }
  if (!last_activity_at) last_activity_at = prev?.lastActivityAt ?? null;
  return { activity_text, last_activity_at };
}

/** 変わったときだけ Hub の lease へ activity を送り、キャッシュにも反映する。失敗しても見回りは止めない */
export async function reportLeaseActivity(
  caps: Caps,
  hubUrl: string,
  leaseId: string,
  status: { state: string; note?: string; last_activity_at?: string },
  now: Date,
  stallSince?: string,
): Promise<void> {
  const prev = state.execStatusCache[leaseId];
  const activity = leaseActivityFor(status, prev, now, stallSince);
  const changed =
    activity.activity_text !== (prev?.activityText ?? null) ||
    activity.last_activity_at !== (prev?.lastActivityAt ?? null);
  state.execStatusCache = {
    ...state.execStatusCache,
    [leaseId]: {
      ...prev,
      activityText: activity.activity_text ?? undefined,
      lastActivityAt: activity.last_activity_at ?? undefined,
    },
  };
  if (!changed) return;
  if (activity.activity_text === null && activity.last_activity_at === null) return;
  await hubPatch(caps.fetch, hubUrl, `/v1/leases/${leaseId}`, activity).catch(() => undefined);
}

/**
 * Worker が途中で公開した Artifact を、タスクの成果物 (kind: doc) として Hub へ載せる。
 * 載せた URL は lease ごとに覚えて2回目からは送らない (artifacts は (kind, ref) で一意なので、
 * 起動し直して覚えが消えても重複はしない)。Hub に届かなくても見回りは止めない
 */
export async function reportPublishedArtifacts(
  caps: Caps,
  hubUrl: string,
  lease: { id: string; task_id: string | null },
  artifacts: readonly { ref: string; title?: string }[] | undefined,
): Promise<void> {
  if (!artifacts || artifacts.length === 0) return;
  const sent = new Set(state.publishedArtifactRefs[lease.id] ?? []);
  for (const artifact of artifacts) {
    if (!artifact.ref || sent.has(artifact.ref)) continue;
    const ok = await hubPut(caps.fetch, hubUrl, "/v1/artifacts", {
      kind: "doc",
      ref: artifact.ref,
      task_id: lease.task_id,
      lease_id: lease.id,
    }).then(
      () => true,
      () => false,
    );
    if (!ok) continue;
    sent.add(artifact.ref);
    state.publishedArtifactRefs = {
      ...state.publishedArtifactRefs,
      [lease.id]: [...sent],
    };
  }
}

/**
 * 済んだ報告の成果物 (pr と URL の artifacts) を、タスクの成果物として Hub へ載せる。
 * 載せた ref は lease ごとに覚えて2回目からは送らない (reportPublishedArtifacts と同じ控えを使う)
 */
export async function reportDeliverables(
  caps: Caps,
  hubUrl: string,
  lease: { id: string; task_id: string | null },
  report:
    | {
        pr?: string | null;
        artifacts?: readonly { kind?: string | null; ref?: string | null }[] | null;
      }
    | undefined,
): Promise<void> {
  const urls = deliverableUrls(report);
  if (urls.length === 0) return;
  const sent = new Set(state.publishedArtifactRefs[lease.id] ?? []);
  const registeredCommits: string[] = [];
  for (const url of urls) {
    // quartetto のコミットは面の判定を付けて登録する。判定が変わったら送り直せるよう控えの鍵に判定も入れる
    const data = await artifactDataWithDeploy(
      caps.processRun,
      caps.sessionRoot?.() ?? null,
      url.kind,
      url.ref,
      undefined,
      { fetch: caps.fetch, url: hubUrl },
    );
    const sentKey = data ? `${url.ref}|${JSON.stringify(data.deploy)}` : url.ref;
    if (sent.has(sentKey)) {
      if (url.kind === "commit") registeredCommits.push(url.ref);
      continue;
    }
    const ok = await hubPut(caps.fetch, hubUrl, "/v1/artifacts", {
      kind: url.kind,
      ref: url.ref,
      task_id: lease.task_id,
      lease_id: lease.id,
      ...(data ? { data } : {}),
    }).then(
      () => true,
      () => false,
    );
    if (!ok) continue;
    if (url.kind === "commit") registeredCommits.push(url.ref);
    sent.add(sentKey);
    state.publishedArtifactRefs = {
      ...state.publishedArtifactRefs,
      [lease.id]: [...sent],
    };
  }
  await supersedeReplacedCommits(
    caps.processRun,
    caps.sessionRoot?.() ?? null,
    { fetch: caps.fetch, url: hubUrl },
    lease.id,
    lease.task_id,
    registeredCommits,
  );
}

/** FIX-11: 報告が無い Worker へやり直しを求める上限 */
export const REPORT_RETRY_LIMIT = 2;

export const REPORT_RETRY_TEXT =
  "最後の応答に qt-report ブロックがありませんでした。作業が終わっている場合は、指示書の「# 報告」の形式で qt-report を書いて報告し直してください。まだ終わっていない場合は、その旨を status: needs_input の qt-report で報告してください。";

/** 指示書の「# 報告」は Worker の文脈が縮むと消えるので、読めなかった理由と JSON の形を添えて送る */
export function reportRetryText(question: string | undefined): string {
  const detail = (question ?? "").split(NO_REPORT_MESSAGE)[1]?.replace(/^。/, "").trim();
  return detail ? `${REPORT_RETRY_TEXT}\n${detail}` : REPORT_RETRY_TEXT;
}

/** 成果物を求める前に Hub へ残す報告の長さの上限 */
export const REPORT_SUMMARY_MAX = 4000;

/** 完了の関門: 済んだ報告に成果物の URL が無いときの問いと、Worker へ送り直す文 (同じ文を使う) */
export const NO_DELIVERABLE_MESSAGE =
  "完了の報告に成果物の URL がありません。コードの作業は PR かコミットの URL、調べ物は Artifact などのリンクを artifacts に入れて、報告を出し直してください。押してもサービスの入口が開くだけの URL は数えません。Diversion のコミットは https://app.diversion.dev/repo/<dv.repo.…>/commit/<dv.commit.N>/view の形で書いてください";

/** 調べ物と文書の報告は Conductor が Artifact にする決まりなので、URL が無くても Worker へ送り返さない */
export const CONDUCTOR_PUBLISH_WORK_KINDS: readonly string[] = ["research", "docs"];

export const CONDUCTOR_PUBLISH_MESSAGE =
  "調べ物の報告に成果物の URL がありません（Worker へは送り返していません）。報告の本文を Conductor が Artifact にし、kind: doc でタスクの成果物に付けてください。付けるとタスクが完了になります";

export async function checkWorkerReport(
  ctx: WakeContext,
  lease: ActiveLease,
  label: string,
  observed: ObservedWorker,
  kind: string | undefined,
  recordWatch: ReturnType<typeof makeWatch>["recordWatch"],
): Promise<ObservedWorker | null> {
  const { caps, hubUrl, deps, add, info, leaseOpen } = ctx;
  let status = observed;
  // 途中で公開した Artifact は、状態が変わらなくてもタスクの成果物へ載せる
  await reportPublishedArtifacts(caps, hubUrl, lease, status.published_artifacts);
  // 完了の関門: 済んだ報告に成果物の URL が無ければ完了として受けず、URL を求めて needs_input にする
  if (status.state === "finished" && status.report?.status === "done") {
    const urls = deliverableUrls(status.report);
    if (
      urls.length === 0 &&
      CONDUCTOR_PUBLISH_WORK_KINDS.includes(lease.external_ref?.work_kind ?? "")
    ) {
      // 済んだ報告のまま記録し、Conductor が Artifact を付けた時点で Hub が完了にする
      // Worker の状態の行は同じ ref の控えを置き換えるので、タスクの ref で出す
      add({
        kind: "task",
        ref: lease.task_id ?? lease.id,
        action: "publish_report",
        category: "attention",
        text: `${label}：${CONDUCTOR_PUBLISH_MESSAGE}`,
        dedupe: `worker:${lease.id}:publish:${reportKeyOf(status.report)}`,
        recheck: leaseOpen(lease.id),
      });
    } else if (urls.length === 0) {
      const retries = state.deliverableRetries[lease.id] ?? 0;
      if (deps.sendExec && retries < REPORT_RETRY_LIMIT) {
        state.deliverableRetries = {
          ...state.deliverableRetries,
          [lease.id]: retries + 1,
        };
        // 続きを送るとエージェントの控えが上書きされ報告が消えるので、送る前に中身を Hub に残す
        const summary = status.report.summary ?? "";
        await recordWatch(lease, "ask_deliverable", (summary.split("\n")[0] ?? "").slice(0, 120), {
          report_summary: summary.slice(0, REPORT_SUMMARY_MAX),
        });
        await deps.sendExec(lease, NO_DELIVERABLE_MESSAGE).catch(() => undefined);
      }
      status = {
        ...status,
        state: "needs_input",
        questions: [NO_DELIVERABLE_MESSAGE],
        deliverable_waiting: true,
      };
    } else {
      if (state.deliverableRetries[lease.id]) {
        const rest = { ...state.deliverableRetries };
        delete rest[lease.id];
        state.deliverableRetries = rest;
      }
      await reportDeliverables(caps, hubUrl, lease, status.report);
    }
  }
  if (await recoveryFor(kind).recover?.(ctx, lease, label, status)) return null;
  // FIX-11: 報告が無い needs_input は、まず Worker へ報告のやり直しを求める (最大2回)
  const noReportQ =
    status.state === "needs_input"
      ? (status.questions ?? []).find((q) => q.includes(NO_REPORT_MESSAGE))
      : undefined;
  const noReport = noReportQ !== undefined;
  if (status.state !== "needs_input" && state.reportRetries[lease.id]) {
    const retries = { ...state.reportRetries };
    delete retries[lease.id];
    state.reportRetries = retries;
    forgetSeen(`worker:${lease.id}:noreport`);
  }
  if (noReport && deps.sendExec) {
    const retries = state.reportRetries[lease.id] ?? 0;
    if (retries < REPORT_RETRY_LIMIT) {
      state.reportRetries = { ...state.reportRetries, [lease.id]: retries + 1 };
      await deps.sendExec(lease, reportRetryText(noReportQ)).catch(() => undefined);
      info(
        "mod",
        lease.id,
        "report_retry",
        `Worker ${lease.id} へ報告のやり直しを求めました (${retries + 1}/${REPORT_RETRY_LIMIT})`,
        leaseOpen(lease.id),
      );
      return null;
    }
    add({
      kind: "worker",
      ref: lease.id,
      action: "no_report",
      category: "attention",
      text: `${label}が報告のないまま、やり直しの上限 (${REPORT_RETRY_LIMIT}回) に達しました`,
      dedupe: `worker:${lease.id}:noreport`,
      recheck: leaseOpen(lease.id),
    });
    return null;
  }
  return status;
}
