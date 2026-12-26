import { MuseNotSent } from "@quartetto/core/pure/muse-run";
import { workerBriefRefusal } from "@quartetto/core/pure/worker-guard";
import {
  DEFAULT_RUNNER_KIND,
  RUNNER_KINDS,
  isRunnerKind,
} from "@quartetto/core/pure/worker-profile";
import { leaseActivityFor } from "@quartetto/core/pure/worker-progress";
import { runnerProfile, threadOwner, threadUrl } from "@quartetto/core/pure/worker-target";
import { projectLocalOf } from "../src/adapters/workspace.js";
import type { Caps } from "../src/caps.js";
import { type Obj, adapterFor, fetchLeaseContext } from "../src/exec-context.js";
import { isSelfHost } from "../src/host-shell.js";
import { HubRequestError, hubGet, hubPost } from "../src/hub-client.js";
import { LIFECYCLE_STEPS } from "../src/lifecycle-steps.js";
import { runCleanup } from "../src/lifecycle.js";
import {
  checkWorkerClose,
  finishWorker,
  observeRun,
  recordWorkerOutputs,
} from "../src/worker-runtime.js";
import { startLeasedWorker } from "../src/worker-start.js";
import { localFullWorkloads } from "../src/workload-budget.js";
import { closeStopsWorker, instructionHolds } from "./control.js";
import { observeOwnedThread, requestThreadCancel } from "./muse-cancel.js";
import { openOutbox } from "./outbox.js";
import { checkpoint, inspect } from "./ownership.js";
import { createPollTiming } from "./poll-timing.js";
import { type RestartOrder, createRestarts } from "./restart.js";
import { restoreThread, runnerBinding } from "./thread.js";
import { runRunnerWork } from "./work-order.js";

interface Start {
  kind?: string;
  provider_id?: string | null;
  request_id: string;
  task_id: string;
  lease_id: string;
  task_status: string;
  version: number;
  input: Obj;
  status: string;
  reason: string | null;
  external_ref: Obj;
  activity_text: string | null;
  last_activity_at: string | null;
  result: Obj | null;
  control?: "close" | "cancel" | "interrupt" | null;
  branch_override?: { brief_branch: string; brief_pr?: string };
  previous?: { request_id: string; task_id: string; lease_id: string } | null;
}

export function createRunner(caps: Caps, hubUrl: string, host: string, restartRunner?: () => void) {
  if (!/^[a-zA-Z0-9_-]+$/.test(host)) throw new Error("ホスト ID が不正です");
  const restarts = createRestarts(caps, hubUrl, host, restartRunner);
  const startedAt = new Date().toISOString();
  const warnSlowPoll = createPollTiming();
  const cancelAttempts = new Map<string, boolean>();
  const contendedStops = new Map<string, number>();
  /** 停止を試みて、停止ボタンが無かった lease */
  const absentStops = new Set<string>();
  const queue: { cursor?: string } = {};
  const observationReports = new Map<
    string,
    { sentAt: number; observedAt: number; signature: string; continuous: boolean }
  >();
  // 古い Hub は継続の項目を受け付けないため、断られたら以後は付けずに送る
  const observationContinuity = { supported: true };
  return async function poll(signal?: AbortSignal, acceptNew = () => true) {
    if (signal?.aborted) return false;
    const beganAt = performance.now();
    const timing = { museReads: 0, museStatus: 0 };
    const outbox = openOutbox(hubUrl, host);
    try {
      return await runPass(
        caps,
        hubUrl,
        host,
        outbox,
        acceptNew,
        timing,
        cancelAttempts,
        contendedStops,
        absentStops,
        queue,
        { restarts, startedAt },
        observationReports,
        observationContinuity,
        signal,
      );
    } finally {
      outbox.close();
      const now = performance.now();
      warnSlowPoll(now, now - beganAt, timing.museReads, timing.museStatus);
    }
  };
}

async function runPass(
  caps: Caps,
  hubUrl: string,
  host: string,
  outbox: ReturnType<typeof openOutbox>,
  acceptNew: () => boolean,
  timing: { museReads: number; museStatus: number },
  cancelAttempts: Map<string, boolean>,
  contendedStops: Map<string, number>,
  absentStops: Set<string>,
  queue: { cursor?: string },
  restart: { restarts: ReturnType<typeof createRestarts>; startedAt: string },
  observationReports: Map<
    string,
    { sentAt: number; observedAt: number; signature: string; continuous: boolean }
  >,
  observationContinuity: { supported: boolean },
  signal?: AbortSignal,
) {
  const path = `/v1/runner/${host}`;
  let contentionRetryUsed = false;
  const bindings = new Map(
    RUNNER_KINDS.flatMap((kind) => {
      const binding = runnerBinding(caps, kind);
      return binding ? [[kind, binding] as const] : [];
    }),
  );
  const kinds = [...bindings.keys()].join(",");
  async function report(row: Start, status: string, details: Obj) {
    const reason = typeof details.reason === "string" ? details.reason.slice(0, 2000) : undefined;
    const result = details.result as Obj | undefined;
    const activity = details.activity as Obj | undefined;
    const ref = details.external_ref as Obj | undefined;
    const thread = runnerProfile(row.kind ?? DEFAULT_RUNNER_KIND)?.thread;
    if (
      row.result?.reconnect_requested !== true &&
      details.progress_observation === undefined &&
      status === row.status &&
      result?.permission_digest === row.result?.permission_digest &&
      result?.approval_waiting === row.result?.approval_waiting &&
      result?.approval_evidence === row.result?.approval_evidence &&
      (reason ?? null) === row.reason &&
      (!activity ||
        (activity.activity_text === row.activity_text &&
          activity.last_activity_at === row.last_activity_at)) &&
      (!ref ||
        (ref.pid === row.external_ref?.pid &&
          (!thread || threadUrl(thread, ref) === threadUrl(thread, row.external_ref)) &&
          ref.cancel_requested === row.external_ref?.cancel_requested &&
          ref.cancel_click_acknowledged === row.external_ref?.cancel_click_acknowledged))
    )
      return {};
    // 変化の無い観測報告は60秒に1回まで。終了・停止・指示の報告は間引かない
    const observationSignature =
      status === "running" &&
      details.progress_observation !== undefined &&
      result === undefined &&
      (reason ?? null) === row.reason &&
      activity?.activity_text === row.activity_text &&
      activity?.last_activity_at === row.last_activity_at
        ? JSON.stringify([
            activity?.activity_text,
            activity?.last_activity_at,
            details.progress_observation,
            ref?.pid,
            thread ? threadUrl(thread, ref ?? {}) : null,
            ref?.cancel_requested,
          ])
        : null;
    // 間引いた間も観測が45秒より空かず続いていたかを Hub に伝え、停滞の数え直しを防ぐ
    let continuous = false;
    if (observationSignature) {
      const now = Date.now();
      const last = observationReports.get(row.lease_id);
      if (last?.signature === observationSignature) {
        continuous = last.continuous && now - last.observedAt <= 45_000;
        if (now - last.sentAt < 60_000) {
          observationReports.set(row.lease_id, { ...last, observedAt: now, continuous });
          return {};
        }
      }
    } else if (status !== "running" || details.progress_observation === undefined) {
      observationReports.delete(row.lease_id);
    }
    const terminal = status === "finished" || status === "failed";
    if (terminal) outbox.save(row, { status, details });
    const send = (withContinuity: boolean) =>
      hubPost(caps.fetch, hubUrl, `${path}/${row.request_id}/report`, {
        lease_id: row.lease_id,
        version: row.version,
        status,
        ...details,
        ...(observationSignature && withContinuity
          ? { progress_observations_continuous: continuous }
          : {}),
        reason,
      }) as Promise<Obj>;
    let updated: Obj;
    try {
      updated = await send(observationContinuity.supported);
    } catch (err) {
      if (
        !observationSignature ||
        !observationContinuity.supported ||
        !(err instanceof HubRequestError) ||
        err.code !== "validation_failed" ||
        !err.message.includes("progress_observations_continuous")
      ) {
        if (observationSignature) {
          const last = observationReports.get(row.lease_id);
          if (last?.signature === observationSignature)
            observationReports.set(row.lease_id, { ...last, observedAt: Date.now(), continuous });
        }
        throw err;
      }
      observationContinuity.supported = false;
      updated = await send(false);
    }
    if (terminal) outbox.acknowledge(row.lease_id);
    if (observationSignature) {
      const now = Date.now();
      observationReports.set(row.lease_id, {
        sentAt: now,
        observedAt: now,
        signature: observationSignature,
        continuous: true,
      });
    }
    return updated;
  }
  async function context(row: Start) {
    const ctx = await fetchLeaseContext(caps.fetch, hubUrl, row.lease_id, row.request_id);
    const self = await caps.selfHost?.();
    // エージェントの SSH 設定は Muse の操作先であり、lease の作業ホストとは別。
    const ssh = String(ctx.host?.config?.ssh_host ?? "");
    const local = projectLocalOf(ctx.project.config, ssh);
    const binding = ctx.agent && isRunnerKind(ctx.agent.kind) ? bindings.get(ctx.agent.kind) : null;
    const hostless = !!binding?.thread && !ctx.host && ctx.lease.host_id === null;
    if (
      !ctx.agent ||
      !isRunnerKind(ctx.agent.kind) ||
      !binding ||
      (binding.thread && binding.thread.control.host !== ctx.agent.config?.control_host) ||
      ctx.agent.kind !== (row.kind ?? DEFAULT_RUNNER_KIND) ||
      ctx.agent.kind !== (row.input.kind ?? DEFAULT_RUNNER_KIND) ||
      (ctx.provider?.id ?? null) !== (row.provider_id ?? null) ||
      (row.input.provider_id && ctx.provider?.id !== row.input.provider_id) ||
      (!hostless && ctx.host?.id !== host) ||
      ctx.lease.task_id !== row.task_id ||
      ctx.project.id !== row.input.project_id ||
      !self ||
      (!hostless && (!isSelfHost(ssh, self) || (local && !isSelfHost(local.host, self))))
    )
      throw new Error("割り当てられた Worker、作業場所またはプロジェクトが一致しません");
    return { ctx, thread: binding.thread };
  }
  // 操作先で送信前に止まったことが確定。起動前に保存した owner.json だけでは
  // 送信済みとは言えない。応答を失っても、次の照合で同じ記録から枠を返せる。
  function notSubmitted(row: Start, err: unknown) {
    if (
      !(err instanceof MuseNotSent) ||
      row.kind !== "muse" ||
      row.lease_id !== err.lease_id ||
      row.task_id !== err.task_id ||
      row.external_ref?.task_url != null ||
      row.status === "running"
    )
      return null;
    return report(row, "failed", {
      reason:
        row.task_status === "cancelled"
          ? "task_cancelled"
          : row.control === "cancel"
            ? "cancelled"
            : err.message,
      result: { launch: "not_submitted", failure_code: err.reason },
    });
  }
  async function start(row: Start) {
    let launched = false;
    let reported = false;
    try {
      const { ctx } = await context(row);
      if (
        row.control === "cancel" ||
        row.task_status === "cancelled" ||
        (ctx.task as Obj)?.status === "cancelled"
      ) {
        reported = true;
        return await report(row, "failed", {
          reason: row.control === "cancel" ? "cancelled" : "task_cancelled",
        });
      }
      const { acceptance } = row.input;
      const conflict =
        !Array.isArray(acceptance) ||
        !acceptance.every((line) => typeof line === "string") ||
        workerBriefRefusal(acceptance);
      if (conflict) {
        reported = true;
        return await report(row, "failed", {
          reason: "brief_conflict",
        });
      }
      let previousRun: Obj | undefined;
      if (row.input.from_lease_id) {
        if (
          !row.previous ||
          row.previous.lease_id !== row.input.from_lease_id ||
          !runnerProfile(row.kind ?? DEFAULT_RUNNER_KIND)?.reuse
        )
          throw new Error("引き継ぎ元の依頼が一致しません");
        const previous = await inspect(
          { ...row.previous, kind: row.kind, provider_id: row.provider_id },
          caps.processRun,
        );
        if (previous.source !== "process" || previous.exit !== 0)
          throw new Error("引き継ぎ元の終了を確認できません");
        previousRun = previous.ref;
      }
      const input = row.branch_override
        ? { ...row.input, branch: row.branch_override.brief_branch }
        : row.input;
      await startLeasedWorker(caps, hubUrl, ctx, input, row.task_id, {
        previousRun,
        async beforeLaunch(ref) {
          await checkpoint(row, ref);
          launched = true;
        },
        save: (external_ref) => report(row, "running", { external_ref }),
        release: (code, message) => {
          reported = true;
          return report(row, "failed", {
            reason: `${code}: ${message}`,
            external_ref: ctx.lease.external_ref,
          });
        },
      });
    } catch (err) {
      if (reported) throw err;
      await (notSubmitted(row, err) ??
        report(row, launched ? "held" : "failed", { reason: String(err) }));
    }
  }
  // 起動の記録が無く、Hub にも起動の報告が無い依頼は、Worker を起こす前に止まったと分かる。
  // 同じ台の Runner は一度に1つしか回らないので、ほかの経路が起こしている途中でもない。
  async function neverLaunched(row: Start) {
    const thread = runnerProfile(row.kind ?? DEFAULT_RUNNER_KIND)?.thread;
    const reported =
      typeof row.external_ref?.run_dir === "string" ||
      (thread ? threadOwner(thread, row.external_ref) !== null : false);
    if (row.status === "running" || reported)
      throw new Error("起動を報告した依頼の起動記録がありません");
    const cancelled = row.task_status === "cancelled" || row.control === "cancel";
    const cleanup = await context(row)
      .then(({ ctx }) => runCleanup(LIFECYCLE_STEPS, caps, ctx, "start_failed", { hubUrl }))
      .catch((err) => [{ step: "context", ok: false, note: String(err) }]);
    return report(row, "failed", {
      reason: cancelled
        ? row.task_status === "cancelled"
          ? "task_cancelled"
          : "cancelled"
        : "launch_not_recorded: Worker を起こす前に Runner が止まりました",
      result: { cleanup },
    });
  }
  async function reconcile(row: Start) {
    const execution = await inspect(row, caps.processRun);
    if (execution.source === "absent") return neverLaunched(row);
    if (execution.source === "launching") return;
    const { ref } = execution;
    const exit = execution.source === "thread" ? undefined : execution.exit;
    const cancelled = row.task_status === "cancelled" || row.control === "cancel";
    if (exit === null && cancelled) {
      // run.sh は終了記録を書くため残し、確認した親の子プロセスだけに停止を頼む。
      await caps.processRun(["pkill", "-TERM", "-P", String(ref.pid)]);
      return;
    }
    const { ctx, thread } = await context(row);
    if (thread)
      await restoreThread(
        thread,
        ctx,
        ref,
        row.external_ref,
        row.result?.reconnect_requested === true && !cancelled,
      );
    // 指示書の作成後に 依頼元が変更した検収先を起動時の記録で戻さない。
    if (row.branch_override) Object.assign(ref, row.branch_override);
    ctx.lease.external_ref = { ...ctx.lease.external_ref, ...ref };
    const adapter = adapterFor(caps, ctx);
    const interrupt = row.control === "interrupt" && !cancelled;
    const stopping = interrupt && row.result?.interrupted !== true;
    const measuredAdapter =
      adapter.kind === "muse"
        ? {
            ...adapter,
            async status(lease: Parameters<typeof adapter.status>[0]) {
              const beganAt = performance.now();
              try {
                return await adapter.status(lease);
              } finally {
                timing.museReads++;
                timing.museStatus += performance.now() - beganAt;
              }
            },
          }
        : adapter;
    async function requestCancel(label: string, shortProfileLock = false) {
      contendedStops.delete(row.lease_id);
      const outcome = await requestThreadCancel(
        () => adapter.cancel(ctx, shortProfileLock ? { shortProfileLock } : undefined),
        label,
      );
      // A lost response may have followed the click. Do not resend once an
      // attempt may have clicked; keep the lease until observed stopped.
      if (outcome.requested) {
        cancelAttempts.set(row.lease_id, outcome.clickAcknowledged);
        ref.cancel_requested = true;
        if (adapter.kind === "muse" && outcome.clickAcknowledged)
          ref.cancel_click_acknowledged = true;
      } else absentStops.add(row.lease_id);
      if (shortProfileLock && !outcome.requested) return;
      await report(row, "held", { external_ref: ref, reason: outcome.reason });
    }
    const locallyAcknowledged = cancelAttempts.get(row.lease_id);
    if (locallyAcknowledged !== undefined) ref.cancel_requested = true;
    if (adapter.kind === "muse" && locallyAcknowledged === true)
      ref.cancel_click_acknowledged = true;
    const retryCancelReport =
      locallyAcknowledged !== undefined &&
      (!row.external_ref?.cancel_requested ||
        (locallyAcknowledged && row.external_ref?.cancel_click_acknowledged !== true));
    const run = await observeOwnedThread(
      () =>
        observeRun(caps, hubUrl, ctx, measuredAdapter, {
          running: exit === null,
          cancelled: cancelled || stopping,
        }),
      thread &&
        adapter.kind === "muse" &&
        row.control === "cancel" &&
        (!ref.cancel_requested || retryCancelReport)
        ? async () => {
            if (!ref.cancel_requested) return requestCancel(thread.label);
            if (retryCancelReport)
              await report(row, "held", {
                external_ref: ref,
                reason: `${thread.label} の停止結果を再送せず確認しています`,
              });
          }
        : undefined,
    );
    if (!run) return;
    const { status: observed, instruction } = run;
    if (adapter.kind === "muse") {
      const blocker = observed.state === "working" ? observed.observation_blocker : null;
      ref.muse_observation =
        blocker === "muse_profile_lock"
          ? "profile_busy"
          : blocker === "muse_observation_unconfirmed"
            ? "observation_timeout"
            : blocker === "muse_launch_receipt_missing"
              ? "missing_receipt"
              : "responding";
    }
    if (
      observed.state === "working" &&
      observed.observation_blocker === "muse_launch_receipt_missing"
    )
      // Owning a lease on this Runner is not proof that the controller ever
      // recorded a thread. Do not dispatch a stop or release the lease.
      return report(row, "held", {
        external_ref: ref,
        reason: "操作先で Muse の起動記録を確認できません",
      });
    // A finished turn can be a request for input, not the end of the work.
    // Keep the same lease and session so a later instruction can resume it.
    const status =
      !cancelled && observed.state === "finished" && observed.report.status === "needs_input"
        ? { state: "needs_input" as const, questions: observed.report.questions }
        : observed;
    if (stopping && status.state !== "finished") {
      if (!thread || !adapter.interrupt)
        throw new Error("この担当は処理の一時停止に対応していません");
      if (thread.control.stopped(status, row.result?.interrupt_requested === true))
        return report(row, "held", {
          external_ref: ref,
          reason: "停止しました。続きの指示を待っています",
          result: { state: "needs_input", interrupted: true },
        });
      const stop = row.result?.interrupt_requested ? undefined : await adapter.interrupt(ctx);
      if (stop === "not_clicked")
        return report(row, "held", {
          external_ref: ref,
          reason: "対象の停止ボタンを確認できず、押さずに再確認しています",
        });
      return report(row, "held", {
        external_ref: ref,
        reason:
          stop === "unconfirmed"
            ? "一時停止の結果を再送せず確認しています"
            : "一時停止を確認しています",
        result: { interrupt_requested: true },
      });
    }
    if (interrupt && !stopping && !instruction && status.state !== "finished") return;
    // 応答を終えた会話には停止ボタンが無い。押せるまで待つと、報告を受け取れない担当が残り続ける。
    const turnEnded = status.state === "needs_input" && status.turn_ended === true;
    if (thread && cancelled && status.state !== "finished" && !turnEnded) {
      const explicitMuse = adapter.kind === "muse";
      const observedStop = thread.control.stopped(
        status,
        ref.cancel_click_acknowledged === true || absentStops.has(row.lease_id),
      );
      // Absence of a Stop button is not proof that Muse is idle. Its exact,
      // matched thread must also have a readable, positively idle panel.
      const linkedMuseStop =
        explicitMuse &&
        observedStop &&
        status.state === "working" &&
        status.panel_state !== "unknown" &&
        typeof status.panel_status === "string" &&
        status.panel_status !== "unknown" &&
        status.panel_status.trim().length > 0;
      if (!ref.cancel_requested && !linkedMuseStop) {
        if (
          explicitMuse &&
          status.state === "working" &&
          status.observation_blocker === "muse_profile_lock"
        ) {
          const misses = Math.min(3, (contendedStops.get(row.lease_id) ?? 0) + 1);
          contendedStops.set(row.lease_id, misses);
          if (misses < 3 || contentionRetryUsed) return;
          // At most one contended stop enters a bounded writer wait this pass.
          // Its counter resets, so later pending stops get a turn on following passes.
          contentionRetryUsed = true;
          return requestCancel(thread.label, true);
        }
        return requestCancel(thread.label);
      }
      // For a previously attempted stop, preserve the established confirmation
      // rule. Linked panel evidence is needed to omit the initial click only.
      if (!observedStop)
        return report(row, "held", {
          external_ref: ref,
          reason: `${thread.label} の停止を確認しています`,
        });
    }
    if (instruction?.state === "delivered" || instruction?.state === "sending") {
      const resumed = thread ? { ref } : await inspect(row, caps.processRun);
      if (!("ref" in resumed)) return;
      return report(row, "running", {
        external_ref: resumed.ref,
        activity: {
          activity_text:
            instruction.state === "sending" ? "追加指示の受領を確認中" : "追加指示を渡しました",
          last_activity_at: new Date().toISOString(),
        },
      });
    }
    if (instruction && instructionHolds({ control: row.control, cancelled }))
      return report(row, "held", {
        external_ref: ref,
        reason: instruction.detail ?? "追加指示を確認してください",
        result: { instruction: instruction.state },
      });
    if (!cancelled && !row.control && row.result?.instruction && row.external_ref?.pid === ref.pid)
      return;
    // An unread sample is not evidence that a positively observed input
    // request was cleared. There is no active idle series while input-held.
    // Actual instruction outcomes and control have already been handled above.
    if (
      thread &&
      adapter.kind === "muse" &&
      !cancelled &&
      !row.control &&
      row.status === "held" &&
      row.result?.state === "needs_input" &&
      status.state === "working" &&
      (status.observation_blocker === "muse_profile_lock" ||
        status.observation_blocker === "muse_observation_unconfirmed")
    )
      return;
    if (exit === null || (thread && !cancelled && status.state === "working")) {
      const activity = leaseActivityFor(
        status,
        {
          activityText: row.activity_text ?? undefined,
          lastActivityAt: row.last_activity_at ?? undefined,
        },
        new Date(),
      );
      return report(row, "running", {
        external_ref: ref,
        activity,
        // Observations, unlike activity text, must reach Hub even when unchanged.
        // An inconclusive check breaks the series of positive idle samples.
        ...(thread
          ? {
              progress_observation:
                status.state === "working" && status.progress_observation === "confirmed_idle"
                  ? "confirmed_idle"
                  : "unconfirmed",
            }
          : {}),
      });
    }
    if (thread && !cancelled && status.state === "failed" && row.control !== "close")
      return report(row, "held", { external_ref: ref, reason: status.reason, result: status });
    if (run.waiting && !(status.state === "needs_input" && status.approval_waiting)) return;
    if (!cancelled && status.state === "working")
      return report(row, "running", {
        external_ref: ref,
        activity: leaseActivityFor(status, undefined, new Date()),
      });
    // 終了記録のある CLI だけは、入力を待たずに閉じても実行中の処理を失わない。
    const stopped = closeStopsWorker({
      control: row.control,
      cancelled,
      exit,
      thread: Boolean(thread),
      state: status.state,
    });
    if (
      !cancelled &&
      !stopped &&
      (status.state === "needs_input" || status.state === "usage_limited")
    ) {
      const reason =
        status.state === "needs_input"
          ? status.questions.join("\n") || "入力を待っています"
          : "利用上限に達しています";
      return report(row, "held", { external_ref: ref, reason, result: status });
    }
    const result = status.state === "finished" ? status.report : status;
    const success = !cancelled && (thread || exit === 0) && status.state === "finished";
    if (success) await recordWorkerOutputs(caps, hubUrl, ctx, status);
    if (success || stopped) {
      const refusal = await checkWorkerClose(caps, hubUrl, ctx);
      if (refusal)
        return report(row, "held", { external_ref: ref, reason: refusal.reason, result });
    }
    const cleanup = await finishWorker(
      caps,
      hubUrl,
      ctx,
      adapter,
      cancelled ? "cancelled" : "close",
    );
    const details = {
      external_ref: ref,
      result: { ...result, ...(thread ? {} : { exit_code: exit }), cleanup },
    };
    if (success) return report(row, "finished", details);
    if (stopped) return report(row, "failed", { ...details, reason: "stopped" });
    const reason = cancelled
      ? row.task_status === "cancelled"
        ? "task_cancelled"
        : "cancelled"
      : status.state === "finished"
        ? `exit ${exit}`
        : status.state === "failed"
          ? status.reason
          : status.state === "needs_input"
            ? status.questions.join("\n")
            : status.state;
    return report(row, "failed", { ...details, reason: reason || `exit ${exit}` });
  }
  const cursor = queue.cursor;
  // A lost poll or uncertain claim cannot advance past this page.
  queue.cursor = undefined;
  const {
    owned,
    queued,
    all_assigned,
    claim_batch,
    queue_cursor_next,
    restart: order,
  } = (await hubGet(caps.fetch, hubUrl, `${path}/poll`, {
    kinds,
    assigned: "all",
    queue_page: "1",
    started_at: restart.startedAt,
    ...(cursor ? { queue_cursor: cursor } : {}),
  })) as {
    owned: Start[];
    queued: string[];
    all_assigned?: boolean;
    claim_batch?: boolean;
    queue_cursor_next?: string | null;
    restart?: RestartOrder | null;
  };
  await restart
    .restarts(order)
    .catch((error) => console.error(`再起動の依頼を処理できません: ${error}`));
  if (all_assigned) {
    outbox.reconcile(owned);
    const active = new Set(owned.map((row) => row.lease_id));
    for (const id of cancelAttempts.keys()) if (!active.has(id)) cancelAttempts.delete(id);
    for (const id of contendedStops.keys()) if (!active.has(id)) contendedStops.delete(id);
    for (const id of absentStops) if (!active.has(id)) absentStops.delete(id);
  }
  async function observe(row: Start) {
    try {
      const pending = outbox.pending(row);
      if (pending && (row.control === "cancel" || row.task_status === "cancelled"))
        await report(row, "failed", {
          ...pending.details,
          reason: row.task_status === "cancelled" ? "task_cancelled" : "cancelled",
        });
      else if (pending) await report(row, pending.status, pending.details);
      else {
        const kind = row.kind ?? DEFAULT_RUNNER_KIND;
        if (!isRunnerKind(kind) || !bindings.has(kind))
          await report(row, "held", {
            reason: `Runner（${host}）で ${kind} の設定を確認してください`,
            result: row.result ?? undefined,
          });
        else await reconcile(row);
      }
    } catch (err) {
      if (outbox.has(row.lease_id)) {
        console.error(`${row.lease_id} の結果を再送します。 ${String(err)}`);
        return;
      }
      await (
        notSubmitted(row, err) ??
        report(row, "held", { reason: `Worker を照合できません。 ${String(err)}` })
      ).catch(console.error);
    }
  }
  const uniqueQueue = [...new Set(queued)];
  let examinedThrough = 0;
  let batchOutcomeUnknown = false;
  let claimGranted = false;
  const full = queued.length > 0 ? (await localFullWorkloads(caps)).join(",") : "";
  const claimQuery = `kinds=${encodeURIComponent(kinds)}&assigned=all${full ? `&full=${full}` : ""}`;
  async function claim(key: string) {
    try {
      if (claim_batch === true) {
        const at = uniqueQueue.indexOf(key);
        if (batchOutcomeUnknown || at < examinedThrough) return;
        const keys = uniqueQueue.slice(at, at + 8);
        const { start: row, examined } = (await hubPost(
          caps.fetch,
          hubUrl,
          `${path}/claim-batch?${claimQuery}`,
          { keys },
        )) as { start: Start | null; examined: number };
        if (
          !Number.isInteger(examined) ||
          examined < 1 ||
          examined > keys.length ||
          (row === null ? examined !== keys.length : row?.request_id !== keys[examined - 1])
        ) {
          throw new Error("Runner claim batch returned an invalid result");
        }
        examinedThrough = at + examined;
        if (row) {
          claimGranted = true;
          await start(row);
        }
        return;
      }
      const { start: row } = (await hubPost(
        caps.fetch,
        hubUrl,
        `${path}/${key}/claim?${claimQuery}`,
        {},
      )) as {
        start: Start | null;
      };
      if (row) await start(row);
    } catch (err) {
      // A lost response might already own a lease; the next poll reconciles it.
      if (claim_batch === true) batchOutcomeUnknown = true;
      console.error(String(err));
    }
  }
  await runRunnerWork(owned, queued, {
    urgent: (row) =>
      (row.control != null && (row.control !== "interrupt" || row.result?.interrupted !== true)) ||
      row.task_status === "cancelled" ||
      outbox.has(row.lease_id),
    observe,
    claim,
    canClaim: acceptNew,
    signal,
  });
  if (
    claim_batch === true &&
    !signal?.aborted &&
    !claimGranted &&
    !batchOutcomeUnknown &&
    uniqueQueue.length > 0 &&
    examinedThrough === uniqueQueue.length &&
    typeof queue_cursor_next === "string"
  )
    queue.cursor = queue_cursor_next;
  return owned.length === 0 && queued.length === 0 && !order;
}
