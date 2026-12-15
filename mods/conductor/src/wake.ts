import type { Caps } from "./caps.js";
import { RUNNER_CHECK_EVERY_MS } from "./infra-watch.js";
import { organizerTick } from "./organizer.js";
import { usageTicks } from "./usage-scheduler.js";
import { monitorAgenda, monitorInstructions } from "./wake-agenda.js";
import {
  type WakeDeps,
  type WakeMonitor,
  type WakeTickResult,
  runMonitors,
} from "./wake-context.js";
import { readHubEvents } from "./wake-events.js";
import { monitorPrs, monitorRunners } from "./wake-github.js";
import { monitorMemory, sweepHosts } from "./wake-infrastructure.js";
import { type EnqueueInput, type WakeRecheck, enqueue } from "./wake-queue.js";
import { syncConductor } from "./wake-sync.js";
import { monitorTasks } from "./wake-tasks.js";
import { monitorWorkers } from "./wake-workers.js";
export { reportKeyOf } from "./report-seen.js";
export {
  MEMORY_INDEX_MAX_ITEMS,
  MEMORY_INDEX_MAX_CHARS,
  MEMORY_INDEX_LINE_CHARS,
  memoryIndexLines,
  resumeLines,
  wakeOnSessionStart,
} from "./wake-resume.js";
export {
  WAKE_ATTENTION_STATES,
  restartedSince,
  STATUS_FAILURE_LIMIT,
  STATUS_CONFIRM_COUNT,
  STATUS_FAILURE_REWAKE_MS,
  workerStateDetail,
} from "./wake-worker-state.js";
export { PR_ATTENTION_STATES, REWORK_LIMIT } from "./wake-events.js";
export {
  CI_CHECK_EVERY_MS,
  CI_MISSING_MS,
  type OpenPrLike,
  prsMissingCi,
  ORPHAN_PR_CHECK_EVERY_MS,
  ORPHAN_PR_MS,
  orphanPrs,
} from "./wake-github.js";
export {
  UNSTARTED_CHECK_EVERY_MS,
  UNSTARTED_MS,
  UNSTARTED_ANSWERED_MS,
  UNSTARTED_CONDITION_MS,
  UNSTARTED_REPEAT_MS,
  type OpenTaskLike,
  unstartedTasks,
  unstartedLabel,
} from "./wake-tasks.js";
export {
  type LeaseActivity,
  leaseActivityFor,
  reportPublishedArtifacts,
  reportDeliverables,
  REPORT_RETRY_LIMIT,
  REPORT_RETRY_TEXT,
  reportRetryText,
  REPORT_SUMMARY_MAX,
  NO_DELIVERABLE_MESSAGE,
  CONDUCTOR_PUBLISH_WORK_KINDS,
  CONDUCTOR_PUBLISH_MESSAGE,
} from "./wake-reports.js";
export {
  MUSE_ERROR_WAKE_COUNT,
  MUSE_ERROR_RETRY_TEXT,
  museNudgeText,
  MUSE_NUDGE_TEXT,
  museNudgeFailedText,
  museRunningNudgeText,
} from "./adapters/muse-recovery.js";
export type { ActiveLease, WakeDeps, WakeTickResult } from "./wake-context.js";

export const WAKE_INTERVAL_MS = 120_000;

const monitors: readonly WakeMonitor[] = [
  { run: syncConductor },
  { run: readHubEvents },
  { run: monitorPrs },
  { run: monitorRunners, interval: { key: "runnersCheckedAt", ms: RUNNER_CHECK_EVERY_MS } },
  { run: monitorTasks },
  { run: monitorWorkers, enabled: ({ deps }) => !!deps.getExecStatus },
  { run: monitorInstructions },
  { run: monitorAgenda },
  { run: sweepHosts },
  { run: monitorMemory },
];

export async function wakeTick(
  caps: Caps,
  hubUrl: string,
  deps: WakeDeps = {},
  now: Date = new Date(),
): Promise<WakeTickResult> {
  const result: WakeTickResult = { appended: 0, notified: false, resent: 0 };
  const fetch = caps.fetch;
  const t = now.getTime();
  const add = (input: EnqueueInput): void => {
    enqueue(input, t);
  };
  const appendLines: string[] = [];
  const info = (
    kind: string,
    ref: string,
    action: string,
    text: string,
    recheck?: WakeRecheck,
  ): void => {
    appendLines.push(text);
    add({ kind, ref, action, category: "info", text, ...(recheck ? { recheck } : {}) });
  };
  const leaseOpen = (lease: string): WakeRecheck => ({ check: "lease-open", refs: [lease] });

  await runMonitors(monitors, {
    caps,
    hubUrl,
    deps,
    now,
    t,
    fetch,
    result,
    appendLines,
    add,
    info,
    leaseOpen,
  });
  // CX-03: 差分だけを1行ずつ追加する。同じ内容を2回追加しない (cursor とポーリングの比較で担保)
  for (const line of appendLines) {
    caps.uiLog(line);
    result.appended += 1;
  }

  // 記憶の整理役は Conductor の会話の外で走らせる。起こしには何も出さない
  await organizerTick(caps, hubUrl, t).catch(() => undefined);

  return result;
}

export async function monitorUsage(caps: Caps, hubUrl: string, now = new Date()) {
  await usageTicks(caps, hubUrl, now, {}, async (wake) => {
    enqueue({
      kind: "usage",
      ref: wake.poolId,
      action: wake.level,
      category: wake.attention ? "attention" : "info",
      text: wake.reason,
      dedupe: wake.key,
      replaceRef: true,
    });
  });
}
