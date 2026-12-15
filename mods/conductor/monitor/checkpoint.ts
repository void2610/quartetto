import type { MonitorCheckpoint, MonitorNotice } from "@quartetto/core/pure/conductor-inbox";
import { type OrganizerState, organizerState, restoreOrganizer } from "../src/organizer.js";
import { type ConductorState, type WakeEvent, emptyWakeQueue, state } from "../src/state.js";

const fields = [
  "prRework",
  "statusFailures",
  "leaseMotion",
  "leaseNudgedAt",
  "restingPolledAt",
  "execStatusCache",
  "execStatusPending",
  "publishedArtifactRefs",
  "reportRetries",
  "deliverableRetries",
  "museErrorRetries",
  "museDoneNoReport",
  "pendingHubWrites",
  "usageLimitNotifiedUntil",
  "humanNotified",
  "hostAlive",
  "hostAliveAt",
  "hostSweptAt",
  "memoryCheckedAt",
  "ciCheckedAt",
  "orphanPrCheckedAt",
  "unstartedCheckedAt",
  "cancelledLeasesAt",
  "ciQueueCheckedAt",
  "workflowRunCheckedAt",
  "stuckCiPrs",
  "repoCi",
  "runnersCheckedAt",
  "ghRateLimitUntil",
  "ghRateLimitNotifiedUntil",
] as const satisfies readonly (keyof ConductorState)[];

function notice(e: WakeEvent): MonitorNotice {
  if (e.category === "human") throw new Error("人間の発言は専用の取り込み処理で保存してください");
  return {
    kind: e.kind,
    ref: e.ref,
    action: e.action,
    category: e.category,
    text: e.text,
    firstAt: e.firstAt,
    lastAt: e.lastAt,
    count: e.count,
    replaceRef: e.replaceRef,
    recheck: e.recheck,
  };
}

export function restore(checkpoint: MonitorCheckpoint) {
  const { cursor, snapshot, waits } = checkpoint;
  state.eventCursor = String(cursor);
  if (snapshot.organizer && typeof snapshot.organizer === "object")
    restoreOrganizer(structuredClone(snapshot.organizer) as Partial<OrganizerState>);
  state.wakeQueue = emptyWakeQueue();
  state.wakeQueue.primaryWaits = structuredClone(waits);
  if (Array.isArray(snapshot.seen)) state.wakeQueue.seen = snapshot.seen;
  if (snapshot.pendingUsageNotice)
    state.wakeQueue.pendingUsageNotice = snapshot.pendingUsageNotice as {
      until: string;
      attempt: number;
    };
  for (const key of fields) {
    if (!Object.hasOwn(snapshot, key)) continue;
    if (key === "humanNotified") state.humanNotified = new Set(snapshot[key] as string[]);
    else Object.assign(state, { [key]: snapshot[key] });
  }
}

export function checkpointBody(owner: string, base: MonitorCheckpoint) {
  const queue = state.wakeQueue;
  const resolved = Object.entries(base.waits).flatMap(([task_id, wait]) =>
    queue.primaryWaits?.[task_id] ? [] : [{ task_id, since: wait.since }],
  );
  const snapshot: Record<string, unknown> = {
    organizer: structuredClone(organizerState()),
    seen: queue.seen,
    pendingUsageNotice: queue.pendingUsageNotice,
  };
  for (const key of fields)
    snapshot[key] = key === "humanNotified" ? [...state.humanNotified] : state[key];
  return {
    owner,
    version: base.version,
    cursor: Number(state.eventCursor),
    snapshot,
    notices: queue.items.map(notice),
    resolved,
  };
}
