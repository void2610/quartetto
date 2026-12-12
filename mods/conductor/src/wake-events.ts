import { hubGet, hubPost } from "./hub-client.js";
import { state } from "./state.js";
import type { ActiveLease, HubEvent, WakeContext } from "./wake-context.js";
import { enqueueWorkerState } from "./wake-worker-state.js";

export const PR_ATTENTION_STATES = ["ci_failing", "changes_requested", "approved"];

/** PR-05: 差し戻しがこの回数を超えたら人間に判断を仰ぐ */
export const REWORK_LIMIT = 3;

export async function readHubEvents(ctx: WakeContext): Promise<void> {
  const { hubUrl, t, fetch, appendLines, add, info, leaseOpen } = ctx;
  // WK-02: イベントを読む
  const cursor = Number(state.eventCursor ?? "0") || 0;
  const eventsOut = (await hubGet(fetch, hubUrl, "/v1/events", {
    after: String(cursor),
    limit: "500",
  }).catch(() => ({ items: [] as HubEvent[] }))) as { items?: HubEvent[] };
  let maxSeq = cursor;
  for (const ev of eventsOut.items ?? []) {
    maxSeq = Math.max(maxSeq, ev.seq);
    if (ev.type === "worker.status") {
      // mod が status の見回りから書いた分は、見回りの側で控えに入れ済み (同じ変化を2つの出どころから拾わない)
      if (ev.payload.source === "mod") continue;
      const st = String(ev.payload.state ?? "");
      const lease = ev.lease_id ?? "";
      appendLines.push(`Worker の状態が変わりました: ${lease} → ${st}`);
      enqueueWorkerState(lease, lease, st, "", t);
    } else if (ev.type === "artifact" && ev.payload.kind === "pr") {
      const to = String(ev.payload.to ?? "");
      const ref = String(ev.payload.ref ?? "");
      if (!(PR_ATTENTION_STATES.includes(to) || to === "merged" || to === "closed")) continue;
      appendLines.push(`PR ${ref} が ${to} になりました`);
      // PR-06: 起こすのは task_id のある PR だけ。task_id のない PR (人間が作ったものなど) はお知らせ
      add({
        kind: "pr",
        ref,
        action: to,
        category: ev.task_id ? "attention" : "info",
        text: `${ref} ${to}${ev.lease_id ? `（${ev.lease_id}）` : ""}${ev.task_id ? "" : "（task なし）"}`,
        dedupe: `pr:${ref}:${to}:${ev.seq}`,
        replaceRef: true,
        ...(PR_ATTENTION_STATES.includes(to)
          ? { recheck: { check: "pr-state", refs: [ref], state: to } }
          : {}),
      });
      // PR-05: 差し戻しが3回を超えたら question_to_human を登録する
      if (ev.task_id && (to === "ci_failing" || to === "changes_requested")) {
        const counts = { ...state.prRework };
        counts[ref] = (counts[ref] ?? 0) + 1;
        state.prRework = counts;
        if (counts[ref] === REWORK_LIMIT + 1) {
          await hubPost(fetch, hubUrl, "/v1/agenda", {
            kind: "question_to_human",
            content: `PR ${ref} の差し戻しが${REWORK_LIMIT}回を超えました。判断をお願いします`,
            ref,
          }).catch(() => undefined);
        }
      }
    } else if (ev.type === "pr.ci" && ev.payload.ci === "passed") {
      const ref = String(ev.payload.ref ?? "");
      appendLines.push(`PR ${ref} の CI が通りました`);
      // レビューの無いリポジトリでは CI の通過がマージ可の合図なので、タスクの PR なら人間に伝えるため起こす
      add({
        kind: "pr",
        ref,
        action: "ci_passed",
        category: ev.task_id ? "attention" : "info",
        text: `${ref} の CI が通った${ev.task_id ? "（差分を確かめてマージ可を伝える）" : "（task なし）"}`,
        dedupe: `pr:${ref}:ci_passed:${ev.seq}`,
        replaceRef: true,
      });
    } else if (ev.type === "task.cancelled" && ev.task_id) {
      // Console で人間がタスクを消しても Worker は動き続けるので、閉じるのは Conductor に任せる
      const attached = (await hubGet(fetch, hubUrl, "/v1/leases", {
        status: "active",
        task_id: ev.task_id,
      }).catch(() => ({ items: [] }))) as { items?: ActiveLease[] };
      for (const lease of attached.items ?? []) {
        add({
          kind: "worker",
          ref: lease.id,
          action: "task_cancelled",
          category: "attention",
          text: `取り消したタスク ${ev.task_id} に Worker ${lease.id}（${lease.executor_id}）が付いたまま。qt_exec_cancel で閉じる`,
          dedupe: `task-cancelled:${ev.task_id}:${lease.id}`,
          recheck: leaseOpen(lease.id),
        });
      }
    } else if (
      ev.type === "task.status" &&
      ev.payload.reason === "no_deliverable" &&
      ev.payload.to === "interrupted" &&
      ev.task_id
    ) {
      add({
        kind: "task",
        ref: ev.task_id,
        action: "no_deliverable",
        category: "attention",
        text: `タスク ${ev.task_id} は成果物の URL が無いので完了にしていません。成果物の URL を登録するか、Worker に報告を出し直させる`,
        dedupe: `task-no-deliverable:${ev.task_id}:${ev.seq}`,
        recheck: { check: "task-status", refs: [ev.task_id], state: "interrupted" },
      });
    } else if (ev.type === "project.repo_changed") {
      // 未デプロイはいまの状態に出るので、Conductor がその場ですることは無い
      const repo = String(ev.payload.repo ?? "");
      info("repo", repo, "changed", `リポジトリに変化がありました: ${repo}`);
    }
  }
  state.eventCursor = String(maxSeq);
}
