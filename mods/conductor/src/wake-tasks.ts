import { readDeployed } from "./brief.js";
import { deployWaitingText, syncDeployments } from "./deploy-gate.js";
import { hubGet } from "./hub-client.js";
import { isOrganizerTask } from "./organizer-lease.js";
import { checkPrimaryWaits } from "./primary-wait.js";
import { waitsOutsideConductor } from "./task-waiting.js";
import { type WakeContext, runMonitors } from "./wake-context.js";
import { wq } from "./wake-pending.js";

/** 未着手のタスクを洗う間隔と、Worker が付かないまま放っておかれたとみなす長さ */
export const UNSTARTED_CHECK_EVERY_MS = 30 * 60_000;

export const UNSTARTED_MS = 2 * 60 * 60_000;

// 人間の答えを受けて作ったタスクは、すぐ動かす約束なので短く見る
export const UNSTARTED_ANSWERED_MS = 30 * 60_000;

// 条件待ちの条件は書いた時の見立てで、後の人間の発言で消えても誰も見直さないので、この長さで見直させる
export const UNSTARTED_CONDITION_MS = 6 * 60 * 60_000;

/** 同じ顔ぶれが残っても、この間隔で起こし直す */
export const UNSTARTED_REPEAT_MS = 2 * 60 * 60_000;

export interface OpenTaskLike {
  id: string;
  title?: string;
  status?: string;
  updated_at: string;
  data?: {
    organizer?: boolean;
    waiting_on?: string | null;
    condition?: string | null;
    after_task?: string | null;
    answer?: string | null;
  } | null;
}

/** 未着手 (open) のまま放っておかれたタスク。古い順。人間を待つもの (知らせが拾う) と人間が止めたものは除く。
 * unfinished は済んでいないタスクの id。条件待ちで data.after_task が済んでいなければ起こさず、済んでいればすぐ起こす */
export function unstartedTasks(
  tasks: readonly OpenTaskLike[],
  now: number,
  unfinished: ReadonlySet<string> = new Set(),
): OpenTaskLike[] {
  return tasks
    .filter((task) => {
      if (isOrganizerTask(task)) return false;
      if (task.status !== undefined && task.status !== "open") return false;
      if (waitsOutsideConductor(task)) return false;
      const waitingOn = task.data?.waiting_on;
      const after = waitingOn === "condition" ? task.data?.after_task : undefined;
      if (after) return !unfinished.has(after);
      const limit =
        waitingOn === "condition"
          ? UNSTARTED_CONDITION_MS
          : task.data?.answer
            ? UNSTARTED_ANSWERED_MS
            : UNSTARTED_MS;
      return now - Date.parse(task.updated_at) >= limit;
    })
    .sort((a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at));
}

/** 起こしの1行に載せるタスクの名前。条件待ちは、見直す条件を添える */
export function unstartedLabel(task: OpenTaskLike): string {
  const name = `${task.title ?? task.id}（${task.id}）`;
  const condition = task.data?.waiting_on === "condition" ? task.data.condition : undefined;
  const after = task.data?.waiting_on === "condition" ? task.data.after_task : undefined;
  const done = after ? `（先の ${after} が済んだ）` : "";
  return condition ? `${name}［条件待ち${done}：${condition}］` : name;
}

export async function monitorTasks(ctx: WakeContext): Promise<void> {
  const { caps, hubUrl, t, fetch, add } = ctx;
  const waiting = new Set(Object.keys(wq().primaryWaits ?? {}));
  await checkPrimaryWaits(ctx);
  // 中断のまま残ったタスクは、続けるか取り消すかを Conductor が決める (人間に「止まっている」と見せない)
  const interruptedOut = (await hubGet(fetch, hubUrl, "/v1/tasks", {
    status: "interrupted",
  }).catch(() => ({ items: [] }))) as {
    items?: (Omit<OpenTaskLike, "updated_at"> & { updated_at?: string })[];
  };
  for (const task of (interruptedOut.items ?? []).filter(
    (t) => !isOrganizerTask(t) && !waiting.has(t.id) && !waitsOutsideConductor(t),
  )) {
    add({
      kind: "task",
      ref: task.id,
      action: "interrupted",
      category: "attention",
      text: `タスクが中断のまま：${task.title ?? task.id}（${task.id}）。続けるか取り消す`,
      dedupe: `task-interrupted:${task.id}:${task.updated_at ?? ""}`,
      recheck: { check: "task-status", refs: [task.id], state: "interrupted" },
    });
  }

  // デプロイ待ちのタスクは、出すまで完了にならない。手元の記録と Hub を突き合わせてから要対応に出す
  const deployRoot = caps.sessionRoot?.() ?? null;
  if (deployRoot) {
    const waiting = await syncDeployments(
      caps,
      hubUrl,
      deployRoot,
      await readDeployed(caps).catch(() => ({})),
      // 置き換わりの見直しが決められないとデプロイ待ちに残り続けるので、起こしに出す
      (failure) =>
        add({
          kind: "task",
          ref: failure.task_id,
          action: "deploy_supersede_failed",
          category: "attention",
          text: `デプロイ待ちの置き換わり見直しに失敗：${failure.task_id} のコミット ${failure.sha}。${failure.reason}。置き換わり前のコミットが残るとデプロイ待ちから抜けません`,
          dedupe: `deploy-supersede-failed:${failure.task_id}:${failure.sha}:${failure.reason}:${Math.floor(t / UNSTARTED_REPEAT_MS)}`,
          recheck: {
            check: "task-status",
            refs: [failure.task_id],
            state: "deploy_waiting",
          },
        }),
    ).catch(() => []);
    if (waiting.length > 0) {
      add({
        kind: "task",
        ref: "tasks#deploy-waiting",
        action: "deploy_waiting",
        category: "attention",
        text: `デプロイ待ちのタスクが ${waiting.length} 件：${deployWaitingText(waiting)}。面のデプロイ (deploy:hub / deploy:console) で出す`,
        dedupe: `tasks-deploy-waiting:${waiting.map((task) => `${task.task_id}:${task.surfaces.join("+")}`).join(",")}:${Math.floor(t / UNSTARTED_REPEAT_MS)}`,
        replaceRef: true,
        recheck: {
          check: "task-status",
          refs: waiting.map((task) => task.task_id),
          state: "deploy_waiting",
        },
      });
    }
  }

  // 依存の無い作業を1台に積んで放っておかないよう、Worker の付いていない未着手のタスクを Conductor に配らせる
  await runMonitors(
    [
      {
        interval: { key: "unstartedCheckedAt", ms: UNSTARTED_CHECK_EVERY_MS },
        run: async () => {
          const openOut = (await hubGet(fetch, hubUrl, "/v1/tasks", { status: "open" }).catch(
            () => ({
              items: [],
            }),
          )) as { items?: OpenTaskLike[] };
          const unfinished = new Set(
            [...(openOut.items ?? []), ...(interruptedOut.items ?? [])].map((task) => task.id),
          );
          // 先のタスクを待つ条件待ちがあるときだけ、動いているタスクも引く
          if ((openOut.items ?? []).some((task) => task.data?.after_task)) {
            for (const status of ["in_progress", "waiting", "review", "deploy_waiting"]) {
              const out = (await hubGet(fetch, hubUrl, "/v1/tasks", { status }).catch(() => ({
                items: [],
              }))) as { items?: { id: string }[] };
              for (const task of out.items ?? []) unfinished.add(task.id);
            }
          }
          const idle = unstartedTasks(openOut.items ?? [], t, unfinished).filter(
            (task) => !waiting.has(task.id),
          );
          if (idle.length > 0) {
            const head = idle.slice(0, 5).map(unstartedLabel).join("、");
            add({
              kind: "task",
              ref: "tasks#unstarted",
              action: "unstarted",
              category: "attention",
              text: `Worker の付いていない未着手のタスクが ${idle.length} 件：${head}${idle.length > 5 ? " ほか" : ""}。条件待ちは条件がまだ要るかを見直し、空いているエージェントへ配るか、取り消す`,
              dedupe: `tasks-unstarted:${idle.map((task) => task.id).join(",")}:${Math.floor(t / UNSTARTED_REPEAT_MS)}`,
              replaceRef: true,
              recheck: { check: "task-status", refs: idle.map((task) => task.id), state: "open" },
            });
          }
        },
      },
    ],
    ctx,
  );
}
