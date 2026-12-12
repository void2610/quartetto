import { resolveAdapterKind, workerProfile } from "@quartetto/core/pure/worker-profile";
import { MUSE_ERROR_MESSAGE, MUSE_NUDGE_HEAD } from "./executors/muse.js";
import { NUDGE_STILL_MS } from "./lease-motion.js";
import { state } from "./state.js";
import type { ActiveLease, ObservedWorker, WakeContext } from "./wake-context.js";
import { forgetSeen } from "./wake-queue.js";

/** Muse は裏で走らせたコマンドの結果が自動で届くのを待ち続けて止まることがある */
/** Muse 側の応答エラーが続いた回数の上限。これに達したら Conductor を起こす */
export const MUSE_ERROR_WAKE_COUNT = 3;

/** Muse 側の応答エラーを見たとき、mod が Conductor を起こさずに自分で送る続きの催促 */
export const MUSE_ERROR_RETRY_TEXT = "前の応答がエラーで途切れました。続きから進めてください";

export function museNudgeText(minutes: number): string {
  return `${MUSE_NUDGE_HEAD}発言も作業中の表示も手順も${minutes}分変わらないので、見回りに来ました。作業は止めていません。走らせていたコマンドの出力と終了状態を直接見て、続きから進めてください。結果が自動で届くのを待たないでください。長いコマンドは出力をファイルに書かせて裏で走らせ、そのファイルを見に行ってください。止まる必要があるなら、何を待っているかを1行で返してください。`;
}

export const MUSE_NUDGE_TEXT = museNudgeText(NUDGE_STILL_MS / 60_000);

/** 急かしが届かなかったときの起こしの文。承認の求めが出ている間は送信が止まる
 *  (2026-12-12 実測: パネル「承認が必要です」で急かしが30秒たっても会話に現れなかった) ので、
 *  文を送り直すのではなく承認で答えるよう書く。パネルの表示だけでは、どのスレッドの求めかは分からない */
export function museNudgeFailedText(input: {
  label: string;
  waitedMinutes: number;
  failed: string;
  panelStatus?: string | null;
  approvalWaiting?: boolean;
}): string {
  if (input.approvalWaiting || input.panelStatus?.includes("承認が必要")) {
    return `${input.label}は承認の求めが出ていて急かしの文が届きませんでした（${input.failed}）。文を送り直さず、qt_exec_send(approve: true) で答える。どのスレッドの求めかはパネルの表示だけでは分からない`;
  }
  return `${input.label}が${input.waitedMinutes}分動かないため mod が急かしましたが、届きませんでした（${input.failed}）。Worker の最新の発言を読み、次の手を決める`;
}

/** 実行中のコマンドを止めずに送る急かし。Muse はコマンドの区切りで読む */
export function museRunningNudgeText(minutes: number): string {
  return `${MUSE_NUDGE_HEAD}コマンドの実行が${minutes}分続いていますが、止めていません。このコマンドが終わったら、出力と終了状態を直接見て、続きから進めてください。結果が自動で届くのを待たないでください。長いコマンドは出力をファイルに書かせて裏で走らせ、そのファイルを見に行ってください。止まる必要があるなら、何を待っているかを1行で返してください。`;
}

async function recoverMuseResponse(
  ctx: WakeContext,
  lease: ActiveLease,
  label: string,
  status: ObservedWorker,
): Promise<boolean> {
  const { deps, add, info, leaseOpen } = ctx;
  // Muse 側の応答エラーは、Conductor を起こさず mod が自分で続きを頼む。
  // 同じエラーが MUSE_ERROR_WAKE_COUNT 回続いたときだけ Conductor を起こす
  const isMuseError =
    status.state === "needs_input" &&
    (status.questions ?? []).some((q) => q.includes(MUSE_ERROR_MESSAGE));
  if (!isMuseError && state.museErrorRetries[lease.id]) {
    const retries = { ...state.museErrorRetries };
    delete retries[lease.id];
    state.museErrorRetries = retries;
    forgetSeen(`worker:${lease.id}:museerror`);
  }
  if (isMuseError && deps.sendExec) {
    const count = (state.museErrorRetries[lease.id] ?? 0) + 1;
    state.museErrorRetries = { ...state.museErrorRetries, [lease.id]: count };
    if (count < MUSE_ERROR_WAKE_COUNT) {
      await deps.sendExec(lease, MUSE_ERROR_RETRY_TEXT).catch(() => undefined);
      info(
        "mod",
        lease.id,
        "muse_retry",
        `Worker ${lease.id} の応答がエラーで途切れたため、mod が続きを頼みました (${count}/${MUSE_ERROR_WAKE_COUNT})`,
        leaseOpen(lease.id),
      );
      return true;
    }
    add({
      kind: "worker",
      ref: lease.id,
      action: "muse_error",
      category: "attention",
      text: `${label}の Muse 側の応答エラーが ${count} 回続いています：${(status.questions ?? []).join(" / ")}`,
      dedupe: `worker:${lease.id}:museerror`,
      recheck: leaseOpen(lease.id),
    });
    return true;
  }
  return false;
}

interface RecoveryPolicy {
  skipResting: boolean;
  nudge?: {
    text: (minutes: number) => string;
    runningText: (minutes: number) => string;
    failureText: typeof museNudgeFailedText;
  };
  recover?: typeof recoverMuseResponse;
}

const policies: Record<"passive" | "thread", RecoveryPolicy> = {
  passive: { skipResting: false },
  thread: {
    skipResting: true,
    nudge: {
      text: museNudgeText,
      runningText: museRunningNudgeText,
      failureText: museNudgeFailedText,
    },
    recover: recoverMuseResponse,
  },
};

export function recoveryFor(kind: string | undefined): RecoveryPolicy {
  return policies[workerProfile(resolveAdapterKind(kind ?? "", kind))?.recovery ?? "passive"];
}
