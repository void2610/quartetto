import type { Caps } from "./caps.js";
import { updateConductorState } from "./console-sync.js";
import { HubRequestError, hubPost } from "./hub-client.js";
import { state } from "./state.js";
import { usageLimitMessage } from "./usage-policy.js";
import { persistWakeQueue } from "./wake-storage.js";

export async function deliverUsageNotice(caps: Caps, hubUrl: string, now: Date): Promise<boolean> {
  const queue = state.wakeQueue;
  const notice = queue.pendingUsageNotice;
  if (!notice) return false;
  if (!(Date.parse(notice.until) > +now)) {
    queue.pendingUsageNotice = null;
    await persistWakeQueue(caps);
    return false;
  }
  try {
    await hubPost(
      caps.fetch,
      hubUrl,
      "/v1/console/replies",
      {
        text: usageLimitMessage(notice.until),
        finalized: true,
      },
      `usage-limit:${notice.until}:${notice.attempt}`,
    );
  } catch (err) {
    // Hub はエラー応答も記録する。通信断で成否が分からないときだけ同じキーで再送する。
    if (err instanceof HubRequestError && err.status > 0) {
      notice.attempt++;
      await persistWakeQueue(caps);
    }
    return false;
  }
  state.usageLimitNotifiedUntil = notice.until;
  queue.pendingUsageNotice = null;
  await persistWakeQueue(caps);
  return true;
}

export async function publishUsageLimit(
  caps: Caps,
  hubUrl: string,
  now: Date,
  limit: { until: string | null; previous: string | null },
) {
  const { until, previous } = limit;
  const queue = state.wakeQueue;
  if (!until) state.usageLimitNotifiedUntil = null;
  if (until && until !== previous && state.usageLimitNotifiedUntil !== until) {
    queue.pendingUsageNotice = { until, attempt: 0 };
    await persistWakeQueue(caps);
  } else if (queue.pendingUsageNotice && queue.pendingUsageNotice.until !== until) {
    queue.pendingUsageNotice = null;
    await persistWakeQueue(caps);
  }
  if (caps.runtime === "monitor") {
    state.conductorUsageLimitUntil = until;
    return deliverUsageNotice(caps, hubUrl, now);
  }
  const status =
    state.conductorUsageLimitUntil !== until || (!until && previous)
      ? updateConductorState(caps.fetch, hubUrl, {
          state: state.conductorWorking ? "working" : "idle",
          usageLimitUntil: until,
          now,
        }).catch(() => undefined)
      : undefined;
  const [notified] = await Promise.all([deliverUsageNotice(caps, hubUrl, now), status]);
  return notified;
}
