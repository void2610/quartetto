import type { AgentAdapter, ExecStatus, LeaseWithContext } from "@quartetto/core/pure/worker";
import type { Caps } from "./caps.js";
import { linkReportedArtifacts, linkReportedPr } from "./exec-artifacts.js";
import { LIFECYCLE_STEPS } from "./lifecycle-steps.js";
import { runCleanup, runCloseChecks } from "./lifecycle.js";
import { gateFinishedReport } from "./report-ci.js";
import {
  type OnDispatch,
  deliverInstruction,
  hasPending,
  sealInstructions,
} from "./worker-instructions.js";

interface Observation {
  stale?: (raw: ExecStatus) => boolean;
  onDispatch?: OnDispatch;
  running?: boolean;
  cancelled?: boolean;
}

export async function observeRun(
  caps: Caps,
  hubUrl: string,
  ctx: LeaseWithContext,
  adapter: AgentAdapter,
  options: Observation = {},
) {
  const raw = await adapter.status(ctx);
  const stale = () => options.stale?.(raw) === true;
  if (stale()) return null;
  if (
    ctx.lease.status === "released" ||
    options.cancelled ||
    (raw.state === "working" && raw.observation_blocker === "muse_launch_receipt_missing")
  )
    return { status: raw, stale, instruction: null, waiting: false };
  // 終了記録とプロセスの消滅には時差がある。前のプロセスが生きている間は再開も片付けもしない。
  const settling = options.running && raw.state !== "working";
  const pending = hasPending(ctx.lease);
  const instruction =
    pending && !settling
      ? await deliverInstruction(caps, hubUrl, ctx, adapter, raw, {
          onDispatch: options.onDispatch,
        })
      : null;
  const waiting = pending && raw.state !== "usage_limited";
  const status = settling || waiting ? raw : await gateFinishedReport(caps, hubUrl, ctx, raw);
  if (!instruction && stale()) return null;
  return { status, stale, instruction, waiting };
}

export async function recordWorkerOutputs(
  caps: Caps,
  hubUrl: string,
  ctx: LeaseWithContext,
  status: ExecStatus,
  stale: () => boolean = () => false,
) {
  for (const apply of [linkReportedPr, linkReportedArtifacts]) {
    if (stale()) return;
    await apply(caps, hubUrl, ctx, status);
  }
}

export function checkWorkerClose(caps: Caps, hubUrl: string, ctx: LeaseWithContext) {
  return runCloseChecks(LIFECYCLE_STEPS, caps, ctx, { hubUrl });
}

export async function finishWorker(
  caps: Caps,
  hubUrl: string,
  ctx: LeaseWithContext,
  adapter: AgentAdapter,
  mode: "close" | "cancel" | "cancelled",
) {
  await sealInstructions(caps.fetch, hubUrl, ctx.lease, mode !== "close");
  // 動いている Worker を先に止める。周りを先に片付けると、Worker が Unity などを開き直しうる
  if (mode === "cancel") {
    const stop = await adapter.cancel(ctx);
    if (stop === "not_clicked")
      throw new Error("対象の停止ボタンを確認できず、片付けは行っていません");
    if (stop === "unconfirmed")
      throw new Error("停止結果を確認できず、操作の再送や片付けは行っていません");
  }
  // 作業フォルダを base に戻す (adapter.close) 前に Unity などを閉じ、開いたままのエディターに切り替えを読ませない
  const cleanup = await runCleanup(
    LIFECYCLE_STEPS,
    caps,
    ctx,
    mode === "close" ? "closed" : "cancelled",
    { hubUrl },
  );
  if (mode !== "cancel") await adapter.close(ctx);
  return cleanup;
}
