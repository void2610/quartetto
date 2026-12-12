import { hubGet } from "./hub-client.js";
import {
  CI_QUEUE_CHECK_EVERY_MS,
  WORKFLOW_RUN_CHECK_EVERY_MS,
  offlineRunners,
  repoHasCi,
  stuckCiPrs,
  stuckWorkflowRunsOfProjects,
  workflowRunText,
} from "./infra-watch.js";
import { state } from "./state.js";
import { due } from "./wake-context.js";
import { type WakeContext, waitingPrs } from "./wake-context.js";

/** CI の結果の無い PR を洗う間隔と、CI が無いとみなす長さ */
export const CI_CHECK_EVERY_MS = 30 * 60_000;

export const CI_MISSING_MS = 60 * 60_000;

export interface OpenPrLike {
  ref: string;
  project_id?: string | null;
  updated_at: string;
  task_id?: string | null;
  data?: { ci?: string | null; head_sha?: string | null; title?: string | null };
}

/** Hub が追う PR のうち、いまのコミットで CI の結果が無いまま CI_MISSING_MS を過ぎたもの */
export function prsMissingCi(prs: readonly OpenPrLike[], now: number): OpenPrLike[] {
  return prs.filter((pr) => {
    if (!pr.project_id) return false;
    const ci = pr.data?.ci ?? null;
    if (ci === "passed" || ci === "failed") return false;
    return now - Date.parse(pr.updated_at) >= CI_MISSING_MS;
  });
}

/** タスクの無い PR を洗う間隔と、放っておかれたとみなす長さ */
export const ORPHAN_PR_CHECK_EVERY_MS = 24 * 60 * 60_000;

export const ORPHAN_PR_MS = 7 * 24 * 60 * 60_000;

/** タスクに結びつかないまま ORPHAN_PR_MS 動いていない PR。古い順 */
export function orphanPrs(prs: readonly OpenPrLike[], now: number): OpenPrLike[] {
  return prs
    .filter((pr) => !pr.task_id && now - Date.parse(pr.updated_at) >= ORPHAN_PR_MS)
    .sort((a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at));
}

export async function monitorPrs(ctx: WakeContext): Promise<void> {
  const { caps, hubUrl, t, fetch, add } = ctx;
  // CI の走っていない PR は人間に見せる前に Conductor が CI を走らせる。
  // 順番待ちのまま走り出さない CI (ランナー・エージェントの落ち) は5分おきに、Hub の記録で絞った PR だけ GitHub に問う
  const ciMissingDue = due(state.ciCheckedAt, t, CI_CHECK_EVERY_MS);
  const ciQueueDue = due(state.ciQueueCheckedAt, t, CI_QUEUE_CHECK_EVERY_MS);
  const workflowRunDue = due(state.workflowRunCheckedAt, t, WORKFLOW_RUN_CHECK_EVERY_MS);
  const orphanDue = due(state.orphanPrCheckedAt, t, ORPHAN_PR_CHECK_EVERY_MS);
  if (ciMissingDue || ciQueueDue || workflowRunDue || orphanDue) {
    const prsOut = (await hubGet(fetch, hubUrl, "/v1/prs", { state: "open" }).catch(() => ({
      items: [],
    }))) as { items?: OpenPrLike[] };
    if (orphanDue) {
      state.orphanPrCheckedAt = t;
      const orphans = orphanPrs(prsOut.items ?? [], t);
      if (orphans.length > 0) {
        const head = orphans
          .slice(0, 5)
          .map(
            (pr) =>
              `${pr.ref}「${pr.data?.title ?? ""}」（最後に動いた日 ${pr.updated_at.slice(0, 10)}）`,
          )
          .join("、");
        add({
          kind: "pr",
          ref: "prs#orphan",
          action: "orphan_prs",
          category: "attention",
          text: `タスクに結びつかないまま7日以上動いていない PR が ${orphans.length} 件：${head}${orphans.length > 5 ? " ほか" : ""}。タスクにして続けるか、閉じるかを決める`,
          dedupe: `prs-orphan:${orphans.map((pr) => pr.ref).join(",")}`,
          replaceRef: true,
        });
      }
    }
    if (ciMissingDue) {
      state.ciCheckedAt = t;
      for (const pr of prsMissingCi(prsOut.items ?? [], t)) {
        if (!(await repoHasCi(caps, pr.ref.split("#")[0] ?? "", t, state.repoCi))) continue;
        add({
          kind: "pr",
          ref: `${pr.ref}#ci`,
          action: "ci_missing",
          category: "attention",
          text: `${pr.ref} のいまのコミットで CI の結果がありません。CI を走らせる`,
          dedupe: `ci-missing:${pr.ref}:${pr.data?.head_sha ?? ""}`,
        });
      }
    }
    if (ciQueueDue) {
      state.ciQueueCheckedAt = t;
      const stuck = await stuckCiPrs(caps, prsOut.items ?? [], t);
      state.stuckCiPrs = stuck.map((p) => p.ref);
      for (const p of stuck) {
        add({
          kind: "pr",
          ref: `${p.ref}#ci-queued`,
          action: "ci_queued",
          category: "attention",
          text: `${p.ref} の CI が順番待ちのまま走り出しません（${p.queued.slice(0, 3).join("、")}）。ランナー・エージェントが落ちていないか確かめる`,
          dedupe: `ci-queued:${p.ref}:${p.queued.join(",")}`,
        });
      }
    }
    if (workflowRunDue) {
      // main の push や check run の無い pending も拾う。PR の check run で既に出した待ちは重ねない
      state.workflowRunCheckedAt = t;
      // Hub の state=open は ci_failing・approved などを含まないので、要対応の PR を足してマージ・クローズされていない PR にする
      const attention = (await hubGet(fetch, hubUrl, "/v1/prs", { needs_attention: "1" }).catch(
        () => ({ items: [] }),
      )) as { items?: OpenPrLike[] };
      const openRefs = new Set(
        [...(prsOut.items ?? []), ...(attention.items ?? [])].map((p) => p.ref),
      );
      const runs = (
        await stuckWorkflowRunsOfProjects(caps, hubUrl, openRefs, t).catch(() => [])
      ).filter((r) => !(r.prRef && state.stuckCiPrs.includes(r.prRef) && !r.cancelReason));
      if (runs.length > 0) {
        add({
          kind: "ci",
          ref: "actions#queued",
          action: "workflow_queued",
          category: "attention",
          text: workflowRunText(runs),
          dedupe: `workflow-queued:${runs.map((r) => `${r.repo}:${r.id}:${r.status}`).join(",")}`,
          replaceRef: true,
        });
      }
    }
  }
}

export async function monitorRunners(ctx: WakeContext): Promise<void> {
  const { caps, hubUrl, add } = ctx;
  // self-hosted ランナーが落ちていれば、CI が走らなくなる前に起こす (30分おき)
  const down = await offlineRunners(caps, hubUrl).catch(() => [] as string[]);
  if (down.length > 0) {
    add({
      kind: "runner",
      ref: "runners#offline",
      action: "offline",
      category: "attention",
      text: `self-hosted ランナーが offline：${down.join("、")}${waitingPrs()}。立て直す`,
      dedupe: `runner-offline:${down.join(",")}`,
      replaceRef: true,
    });
  }
}
