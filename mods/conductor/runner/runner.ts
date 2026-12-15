import { RUNNER_KIND } from "@quartetto/core/pure/worker-profile";
import { leaseActivityFor } from "@quartetto/core/pure/worker-progress";
import { projectLocalOf } from "../src/adapters/workspace.js";
import type { Caps } from "../src/caps.js";
import { linkReportedArtifacts, linkReportedPr } from "../src/exec-artifacts.js";
import { type Obj, adapterFor, fetchLeaseContext } from "../src/exec-context.js";
import { isSelfHost } from "../src/host-shell.js";
import { hubGet, hubPost } from "../src/hub-client.js";
import { LIFECYCLE_STEPS } from "../src/lifecycle-steps.js";
import { runCleanup, runCloseChecks } from "../src/lifecycle.js";
import { gateFinishedReport } from "../src/report-ci.js";
import { deliverInstruction, hasPending, sealInstructions } from "../src/worker-instructions.js";
import { startLeasedWorker } from "../src/worker-start.js";
import { openOutbox } from "./outbox.js";
import { checkpoint, inspect } from "./ownership.js";

interface Start {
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
  return async function poll() {
    const outbox = openOutbox(hubUrl, host);
    try {
      await runPass(caps, hubUrl, host, outbox);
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
) {
  const path = `/v1/runner/${host}`;
  async function report(row: Start, status: string, details: Obj) {
    const reason = typeof details.reason === "string" ? details.reason.slice(0, 2000) : undefined;
    const activity = details.activity as Obj | undefined;
    const ref = details.external_ref as Obj | undefined;
    if (
      status === row.status &&
      (reason ?? null) === row.reason &&
      (!activity ||
        (activity.activity_text === row.activity_text &&
          activity.last_activity_at === row.last_activity_at)) &&
      (!ref || ref.pid === row.external_ref?.pid)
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
      ctx.agent?.kind !== RUNNER_KIND ||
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
    const { ref, exit } = await inspect(row, caps.processRun);
    const cancelled = row.task_status === "cancelled";
    if (exit === null && cancelled) {
      // run.sh は終了記録を書くため残し、確認した親の子プロセスだけに停止を頼む。
      await caps.processRun(["pkill", "-TERM", "-P", String(ref.pid)]);
      return;
    }
    const ctx = await context(row);
    ctx.lease.external_ref = { ...ctx.lease.external_ref, ...ref };
    const adapter = adapterFor(caps, ctx);
    const raw = await adapter.status(ctx);
    const activity = leaseActivityFor(
      raw,
      {
        activityText: row.activity_text ?? undefined,
        lastActivityAt: row.last_activity_at ?? undefined,
      },
      new Date(),
    );
    // 起動直後や再開直後はファイルの更新より先にプロセスが見える。
    if (exit === null) return report(row, "running", { external_ref: ref, activity });
    if (!cancelled && hasPending(ctx.lease)) {
      const item = await deliverInstruction(caps, hubUrl, ctx, adapter, raw);
      if (item?.state === "delivered") {
        const resumed = await inspect(row, caps.processRun);
        return report(row, "running", {
          external_ref: resumed.ref,
          activity: {
            activity_text: "追加指示を渡しました",
            last_activity_at: new Date().toISOString(),
          },
        });
      }
      if (item)
        return report(row, "held", {
          external_ref: ref,
          reason: item.detail ?? "追加指示を確認してください",
          result: { instruction: item.state },
        });
      if (raw.state !== "usage_limited") return;
    }
    if (!cancelled && row.result?.instruction && row.external_ref?.pid === ref.pid) return;
    const status = await gateFinishedReport(caps, hubUrl, ctx, raw);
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
    if (!cancelled && exit === 0 && status.state === "finished") {
      await linkReportedPr(caps, hubUrl, ctx, status);
      await linkReportedArtifacts(caps, hubUrl, ctx, status);
      const refusal = await runCloseChecks(LIFECYCLE_STEPS, caps, ctx, { hubUrl });
      if (refusal)
        return report(row, "held", { external_ref: ref, reason: refusal.reason, result });
    }
    await sealInstructions(caps.fetch, hubUrl, ctx.lease, cancelled);
    const cleanup = await runCleanup(
      LIFECYCLE_STEPS,
      caps,
      ctx,
      cancelled ? "cancelled" : "closed",
      { hubUrl },
    );
    await adapter.close(ctx);
    const details = { external_ref: ref, result: { ...result, exit_code: exit, cleanup } };
    if (!cancelled && exit === 0 && status.state === "finished")
      return report(row, "finished", details);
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
  const { owned, queued } = (await hubGet(caps.fetch, hubUrl, `${path}/poll`)) as {
    owned: Start[];
    queued: string[];
  };
  outbox.reconcile(owned);
  for (const row of owned) {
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
    try {
      const { start: row } = (await hubPost(caps.fetch, hubUrl, `${path}/${key}/claim`, {})) as {
        start: Start | null;
      };
      if (row) await start(row);
    } catch (err) {
      console.error(String(err));
    }
  }
}
