import { isMuseThread } from "@quartetto/core/pure/muse-run";
import {
  DEFAULT_RUNNER_KIND,
  RUNNER_KINDS,
  isRunnerKind,
} from "@quartetto/core/pure/worker-profile";
import { leaseActivityFor } from "@quartetto/core/pure/worker-progress";
import { runQtMuse } from "../src/adapters/muse.js";
import { projectLocalOf } from "../src/adapters/workspace.js";
import type { Caps } from "../src/caps.js";
import { type Obj, adapterFor, fetchLeaseContext } from "../src/exec-context.js";
import { isSelfHost } from "../src/host-shell.js";
import { hubGet, hubPost } from "../src/hub-client.js";
import {
  checkWorkerClose,
  finishWorker,
  observeRun,
  recordWorkerOutputs,
} from "../src/worker-runtime.js";
import { startLeasedWorker } from "../src/worker-start.js";
import { openOutbox } from "./outbox.js";
import { checkpoint, inspect } from "./ownership.js";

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
}

export function createRunner(caps: Caps, hubUrl: string, host: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(host)) throw new Error("ホスト ID が不正です");
  return async function poll(signal?: AbortSignal) {
    if (signal?.aborted) return;
    const outbox = openOutbox(hubUrl, host);
    try {
      await runPass(caps, hubUrl, host, outbox, signal);
    } finally {
      outbox.close();
    }
  };
}

async function runPass(
  caps: Caps,
  hubUrl: string,
  host: string,
  outbox: ReturnType<typeof openOutbox>,
  signal?: AbortSignal,
) {
  const path = `/v1/runner/${host}`;
  const kinds = RUNNER_KINDS.filter((kind) => kind !== "muse" || caps.museControl).join(",");
  async function report(row: Start, status: string, details: Obj) {
    const reason = typeof details.reason === "string" ? details.reason.slice(0, 2000) : undefined;
    const activity = details.activity as Obj | undefined;
    const ref = details.external_ref as Obj | undefined;
    if (
      status === row.status &&
      (details.result as Obj | undefined)?.permission_digest === row.result?.permission_digest &&
      (reason ?? null) === row.reason &&
      (!activity ||
        (activity.activity_text === row.activity_text &&
          activity.last_activity_at === row.last_activity_at)) &&
      (!ref ||
        (ref.pid === row.external_ref?.pid &&
          ref.task_url === row.external_ref?.task_url &&
          ref.cancel_requested === row.external_ref?.cancel_requested))
    )
      return {};
    const terminal = status === "finished" || status === "failed";
    if (terminal) outbox.save(row, { status, details });
    const updated = (await hubPost(caps.fetch, hubUrl, `${path}/${row.request_id}/report`, {
      lease_id: row.lease_id,
      version: row.version,
      status,
      ...details,
      reason,
    })) as Obj;
    if (terminal) outbox.acknowledge(row.lease_id);
    return updated;
  }
  async function context(row: Start) {
    const ctx = await fetchLeaseContext(caps.fetch, hubUrl, row.lease_id, row.request_id);
    const self = await caps.selfHost?.();
    const ssh = String(ctx.worker.config.ssh_host);
    const local = projectLocalOf(ctx.project.config, ssh);
    if (
      !ctx.agent ||
      !isRunnerKind(ctx.agent.kind) ||
      (ctx.agent.kind === "muse" &&
        (!caps.museControl || caps.museControl.host !== ctx.agent.config?.control_host)) ||
      ctx.agent.kind !== (row.kind ?? DEFAULT_RUNNER_KIND) ||
      ctx.agent.kind !== (row.input.kind ?? DEFAULT_RUNNER_KIND) ||
      (ctx.provider?.id ?? null) !== (row.provider_id ?? null) ||
      (row.input.provider_id && ctx.provider?.id !== row.input.provider_id) ||
      ctx.host?.id !== host ||
      ctx.lease.task_id !== row.task_id ||
      ctx.project.id !== row.input.project_id ||
      !self ||
      !isSelfHost(ssh, self) ||
      (local && !isSelfHost(local.host, self))
    )
      throw new Error("割り当てられた Worker、作業場所またはプロジェクトが一致しません");
    return ctx;
  }
  async function start(row: Start) {
    let launched = false;
    let reported = false;
    try {
      const ctx = await context(row);
      if (row.task_status === "cancelled" || (ctx.task as Obj)?.status === "cancelled")
        throw new Error("依頼が取り消されています");
      await startLeasedWorker(caps, hubUrl, ctx, row.input, row.task_id, {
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
      await report(row, launched ? "held" : "failed", { reason: String(err) });
    }
  }
  async function reconcile(row: Start) {
    const execution = await inspect(row, caps.processRun);
    const { ref } = execution;
    const thread = execution.source === "thread";
    const exit = thread ? undefined : execution.exit;
    const cancelled = row.task_status === "cancelled";
    if (exit === null && cancelled) {
      // run.sh は終了記録を書くため残し、確認した親の子プロセスだけに停止を頼む。
      await caps.processRun(["pkill", "-TERM", "-P", String(ref.pid)]);
      return;
    }
    const ctx = await context(row);
    if (thread) {
      if (
        ref.muse_control_host !== caps.museControl?.host ||
        (row.external_ref?.muse_control_host &&
          row.external_ref.muse_control_host !== ref.muse_control_host)
      )
        throw new Error("Muse の操作ホストが起動時と異なります");
      // 起動の報告が Hub に届いていなくても、操作ホストが保存した URL で同じ会話に戻れる。
      const url = row.external_ref?.task_url ?? (await runQtMuse(caps, ctx, ["lookup"])).task_url;
      if (!isMuseThread(url)) throw new Error("Muse の起動先を確認できません");
      ref.task_url = url;
      if (row.external_ref?.cancel_requested === true) ref.cancel_requested = true;
    }
    ctx.lease.external_ref = { ...ctx.lease.external_ref, ...ref };
    const adapter = adapterFor(caps, ctx);
    const run = await observeRun(caps, hubUrl, ctx, adapter, { running: exit === null, cancelled });
    if (!run) return;
    const { status, instruction } = run;
    if (thread && cancelled && status.state !== "finished") {
      // Muse の停止ボタンを押せても、実際に動きが止まるまでは作業場所を解放しない。
      if (!row.external_ref?.cancel_requested) {
        await adapter.cancel(ctx);
        ref.cancel_requested = true;
        return report(row, "held", { external_ref: ref, reason: "Muse の停止を確認しています" });
      }
      if (status.state !== "working" || status.stop_visible !== false || status.busy !== false)
        return report(row, "held", { external_ref: ref, reason: "Muse の停止を確認しています" });
    }
    if (instruction?.state === "delivered" || instruction?.state === "sending") {
      const resumed = thread ? { ref } : await inspect(row, caps.processRun);
      return report(row, "running", {
        external_ref: resumed.ref,
        activity: {
          activity_text:
            instruction.state === "sending" ? "追加指示の受領を確認中" : "追加指示を渡しました",
          last_activity_at: new Date().toISOString(),
        },
      });
    }
    if (instruction)
      return report(row, "held", {
        external_ref: ref,
        reason: instruction.detail ?? "追加指示を確認してください",
        result: { instruction: instruction.state },
      });
    if (!cancelled && row.result?.instruction && row.external_ref?.pid === ref.pid) return;
    if (exit === null || (thread && !cancelled && status.state === "working")) {
      const activity = leaseActivityFor(
        status,
        {
          activityText: row.activity_text ?? undefined,
          lastActivityAt: row.last_activity_at ?? undefined,
        },
        new Date(),
      );
      return report(row, "running", { external_ref: ref, activity });
    }
    if (thread && !cancelled && status.state === "failed")
      return report(row, "held", { external_ref: ref, reason: status.reason, result: status });
    if (run.waiting && !(status.state === "needs_input" && status.approval_waiting)) return;
    if (!cancelled && status.state === "working")
      return report(row, "running", {
        external_ref: ref,
        activity: leaseActivityFor(status, undefined, new Date()),
      });
    if (!cancelled && (status.state === "needs_input" || status.state === "usage_limited")) {
      const reason =
        status.state === "needs_input"
          ? status.questions.join("\n") || "入力を待っています"
          : "利用上限に達しています";
      return report(row, "held", { external_ref: ref, reason, result: status });
    }
    const result = status.state === "finished" ? status.report : status;
    const success = !cancelled && (thread || exit === 0) && status.state === "finished";
    if (success) {
      await recordWorkerOutputs(caps, hubUrl, ctx, status);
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
    const reason = cancelled
      ? "task_cancelled"
      : status.state === "finished"
        ? `exit ${exit}`
        : status.state === "failed"
          ? status.reason
          : status.state === "needs_input"
            ? status.questions.join("\n")
            : status.state;
    return report(row, "failed", { ...details, reason: reason || `exit ${exit}` });
  }
  const { owned, queued } = (await hubGet(caps.fetch, hubUrl, `${path}/poll`, { kinds })) as {
    owned: Start[];
    queued: string[];
  };
  outbox.reconcile(owned);
  for (const row of owned) {
    if (signal?.aborted) return;
    try {
      const pending = outbox.pending(row);
      if (pending) await report(row, pending.status, pending.details);
      else await reconcile(row);
    } catch (err) {
      if (outbox.has(row.lease_id)) {
        console.error(`${row.lease_id} の結果を再送します。 ${String(err)}`);
        continue;
      }
      await report(row, "held", { reason: `Worker を照合できません。 ${String(err)}` }).catch(
        console.error,
      );
    }
  }
  for (const key of queued) {
    // 引き受けた依頼は Worker の起動結果を記録するまで中断しない。
    if (signal?.aborted) return;
    try {
      const { start: row } = (await hubPost(
        caps.fetch,
        hubUrl,
        `${path}/${key}/claim?kinds=${encodeURIComponent(kinds)}`,
        {},
      )) as {
        start: Start | null;
      };
      if (row) await start(row);
    } catch (err) {
      console.error(String(err));
    }
  }
}
