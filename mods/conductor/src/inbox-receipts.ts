import type { Receipt } from "@quartetto/core/pure/conductor-inbox";
import type { Caps } from "./caps.js";
import { hubPost } from "./hub-client.js";
import { type WakeEvent, state } from "./state.js";

export function rememberReceipts(events: readonly WakeEvent[], outcome: Receipt["outcome"]) {
  const queue = state.wakeQueue;
  const receipts = new Map((queue.pendingReceipts ?? []).map((entry) => [entry.seq, entry]));
  for (const event of events) {
    for (const seq of event.receipts ?? []) receipts.set(seq, { seq, outcome });
  }
  if (receipts.size) queue.pendingReceipts = [...receipts.values()];
}

let sending: Promise<void> | undefined;

export async function sendReceipts(caps: Caps, hubUrl: string) {
  const queue = state.wakeQueue;
  const owner = state.sessionId;
  if (!owner || !queue.pendingReceipts?.length) return;
  const send = async () => {
    while (queue.pendingReceipts?.length) {
      const batch = queue.pendingReceipts.slice(0, 200);
      await hubPost(caps.fetch, hubUrl, "/v1/conductor/inbox/ack", { owner, receipts: batch });
      const done = new Set(batch.map((item) => item.seq));
      queue.pendingReceipts = queue.pendingReceipts.filter((item) => !done.has(item.seq));
    }
  };
  sending ??= send().finally(() => {
    sending = undefined;
  });
  await sending;
}
