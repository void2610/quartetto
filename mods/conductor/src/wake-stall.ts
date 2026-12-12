import { hubGet, hubPost } from "./hub-client.js";
import {
  COMMAND_STILL_MS,
  type FollowupLike,
  NUDGE_REPEAT_MS,
  NUDGE_STILL_MS,
  noteNudged,
  stillAction,
  stillText,
  waitingByFollowup,
  watchSignalPayload,
} from "./lease-motion.js";
import { state } from "./state.js";
import type { ActiveLease, WakeContext } from "./wake-context.js";
import { STATUS_ERROR_HEAD } from "./wake-context.js";
import { hasSeen } from "./wake-queue.js";
import { recoveryFor } from "./worker-recovery.js";

export function makeWatch(ctx: WakeContext) {
  const { caps, hubUrl, deps, now, t, fetch, info, add, leaseOpen } = ctx;
  // 見張りの手を lease の出来事に残し、Console の経過に出す。書けなければ次の見回りで送り直す
  const recordWatch = async (
    lease: ActiveLease,
    action: string,
    detail: string,
    extra: Record<string, unknown> = {},
  ): Promise<void> => {
    const body = {
      type: "lease.watch",
      lease_id: lease.id,
      task_id: lease.task_id,
      payload: { action, detail, ...extra },
    };
    await hubPost(fetch, hubUrl, "/v1/events", body).catch(() => {
      state.pendingHubWrites = [
        ...state.pendingHubWrites,
        { method: "POST", path: "/v1/events", body },
      ];
    });
  };
  const watchStill = async (
    lease: ActiveLease,
    label: string,
    kind: string | undefined,
    workerState: string,
    content: string,
  ): Promise<void> => {
    const strategy = recoveryFor(kind).nudge;
    const nudge = deps.nudgeExec ?? deps.sendExec;
    const act = stillAction(
      lease.id,
      now,
      strategy !== undefined && workerState === "working" && nudge !== undefined,
      strategy !== undefined || kind === undefined ? workerState : undefined,
    );
    if (act?.kind === "defer") {
      // 同じ停滞では1回だけ残す。書けなければ控えに入れて次の見回りで送り直す
      const m = state.leaseMotion[lease.id];
      if (m && m.urgeDeferredFor !== act.since) {
        state.leaseMotion = {
          ...state.leaseMotion,
          [lease.id]: { ...m, urgeDeferredFor: act.since },
        };
        const body = {
          type: "worker.urge_deferred",
          lease_id: lease.id,
          task_id: lease.task_id,
          payload: { lease_id: lease.id, ...watchSignalPayload(lease.id, act.silentMinutes) },
        };
        await hubPost(fetch, hubUrl, "/v1/events", body).catch(() => {
          state.pendingHubWrites = [
            ...state.pendingHubWrites,
            { method: "POST", path: "/v1/events", body },
          ];
        });
      }
      return;
    }
    if (act?.kind === "nudge" && strategy) {
      const running = state.leaseMotion[lease.id]?.running;
      const waited = (running ? COMMAND_STILL_MS : NUDGE_STILL_MS) / 60_000;
      // 止めると UE のビルドなどを途中で殺すので、コマンドの実行中は止めずに送る
      const send = (running ? deps.sendExec : undefined) ?? nudge;
      const text = running ? strategy.runningText(waited) : strategy.text(waited);
      const failed = await send?.(lease, text).then(
        () => null,
        (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, STATUS_ERROR_HEAD),
      );
      // 届かなかった急かしは急かしたことにせず、次の見回りで送り直しつつ Conductor を起こす
      if (failed) {
        const dedupe = `nudge-failed:${lease.id}:${state.leaseMotion[lease.id]?.since ?? ""}`;
        if (!hasSeen(dedupe)) {
          await recordWatch(
            lease,
            "nudge_failed",
            failed,
            watchSignalPayload(lease.id, act.silentMinutes),
          );
          add({
            kind: "worker",
            ref: `${lease.id}#still`,
            action: "nudge_failed",
            category: "attention",
            text: strategy.failureText({
              label,
              waitedMinutes: waited,
              failed,
              panelStatus: state.leaseMotion[lease.id]?.panelStatus,
              approvalWaiting: state.execStatusCache[lease.id]?.approvalWaiting,
            }),
            dedupe,
            recheck: leaseOpen(lease.id),
          });
        }
        return;
      }
      const repeatedSince = noteNudged(lease.id, now);
      await recordWatch(
        lease,
        "nudge",
        running
          ? `${waited} 分動かず、コマンドを止めずに急かした（実行中: ${running}）`
          : `${waited} 分動かず、作業を止めずに急かした`,
        watchSignalPayload(lease.id, act.silentMinutes),
      );
      // 止めても同じ待ち方を繰り返すなら、急かしでは直らないので Conductor にやり方を指示し直させる
      if (repeatedSince) {
        await recordWatch(lease, "nudge_repeated", `${repeatedSince} にも止めた`);
        add({
          kind: "worker",
          ref: `${lease.id}#still`,
          action: "nudge_repeated",
          category: "attention",
          text: `${label}を${NUDGE_REPEAT_MS / 60_000}分のうちに2回急かしました（前回 ${repeatedSince}）。長い処理を黙って待つのを繰り返しています。スレッドを読み、処理の作りか走らせ方を指示し直す`,
          dedupe: `nudge-repeated:${lease.id}:${now.toISOString()}`,
          recheck: leaseOpen(lease.id),
        });
        return;
      }
      info(
        "mod",
        lease.id,
        "nudge",
        `${label}が${waited}分動かないため、mod が作業を止めずに急かしました`,
        leaseOpen(lease.id),
      );
      return;
    }
    if (act?.kind !== "wake") return;
    const dedupe = `still:${lease.id}:${act.since}:${act.round}`;
    if (hasSeen(dedupe)) return;
    const agendaOut = (await hubGet(fetch, hubUrl, "/v1/agenda", { status: "open" }).catch(() => ({
      items: [] as FollowupLike[],
    }))) as { items?: FollowupLike[] };
    if (waitingByFollowup(agendaOut.items ?? [], [lease.id, lease.task_id ?? ""], now)) return;
    const task = lease.task_id
      ? ((await hubGet(fetch, hubUrl, `/v1/tasks/${lease.task_id}`).catch(() => null)) as {
          title?: string;
          data?: { waiting_on?: string | null } | null;
        } | null)
      : null;
    // 人間の答えを待っている間は、Worker が動かなくても Conductor にできることが無い
    if (task?.data?.waiting_on === "human") return;
    const taskText = lease.task_id
      ? `${task?.title ?? "（題を取れず）"}（${lease.task_id}）`
      : "タスク無し";
    add({
      kind: "worker",
      // 状態の変化の知らせ (同じ kind・ref を置き換える) に消されないよう ref を分ける
      ref: `${lease.id}#still`,
      action: "still",
      category: "attention",
      text: stillText(
        label,
        workerState || "状態を取れず",
        act,
        content.replace(/^Muse のスレッド: /, "").slice(0, 120),
        taskText,
      ),
      dedupe,
      recheck: { check: "lease-still", refs: [lease.id], state: act.since },
    });
    await recordWatch(
      lease,
      "wake",
      `${act.minutes} 分動かず${act.nudged ? "、急かしても動かない" : ""}`,
    );
  };
  return { watchStill, recordWatch };
}
