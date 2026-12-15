import type { Caps } from "./caps.js";
import { markUnanswered } from "./console-reply-guard.js";
import { hubPost } from "./hub-client.js";
import { rememberReceipts, sendReceipts } from "./inbox-receipts.js";
import { type WakeCategory, type WakeEvent, state } from "./state.js";
import { composeWakeText } from "./wake-message.js";
import {
  WAKE_CHECK_MESSAGES,
  WAKE_MAX_ATTEMPTS,
  WAKE_REDELIVER_MS,
  markHandled,
  messageIdsOf,
  wakeMarker,
  wq,
} from "./wake-pending.js";
import { persistWakeQueue } from "./wake-storage.js";

/** 起こした記録を手元の wake.log と Hub のイベント conductor.wake に残す (作り直しの前後で回数を比べる) */
export async function recordWake(
  caps: Caps,
  hubUrl: string,
  entry: {
    at: number;
    seq: number;
    trigger: string;
    route: "submit" | "context";
    events: readonly WakeEvent[];
    chars: number;
  },
): Promise<void> {
  const counts: Record<WakeCategory, number> = { human: 0, attention: 0, info: 0 };
  for (const e of entry.events) counts[e.category] += 1;
  const payload = {
    seq: entry.seq,
    trigger: entry.trigger,
    route: entry.route,
    counts,
    chars: entry.chars,
  };
  const line = JSON.stringify({ at: new Date(entry.at).toISOString(), ...payload });
  if (typeof caps.processRun === "function") {
    await caps
      .processRun([
        "sh",
        "-c",
        'd="${2:-$HOME/.local/share/quartetto}"; umask 077; mkdir -p "$d" && printf "%s\\n" "$1" >> "$d/wake.log"',
        "sh",
        line,
        state.runtimeDir ?? "",
      ])
      .catch(() => undefined);
  }
  if (hubUrl) {
    await hubPost(caps.fetch, hubUrl, "/v1/events", { type: "conductor.wake", payload }).catch(
      () => undefined,
    );
  }
}

export async function finishDelivery(
  caps: Caps,
  hubUrl: string,
  events: readonly WakeEvent[],
  outcome: "delivered" | "failed" | "dismissed" = "delivered",
) {
  if (!events.length) return;
  rememberReceipts(events, outcome);
  await persistWakeQueue(caps);
  await sendReceipts(caps, hubUrl).catch(() => undefined);
  if (outcome === "dismissed") return;
  // Hub に連番を持たない発言も、保存済みの配信履歴から確認できる。
  for (const event of events) {
    if (event.receipts?.length) continue;
    for (const id of messageIdsOf(event)) {
      await hubPost(
        caps.fetch,
        hubUrl,
        `/v1/console/messages/${id}/${outcome === "failed" ? "delivery-failed" : "delivered"}`,
        {},
      ).catch(() => undefined);
    }
  }
}

function markerSeen(recent: readonly { role: string; text: string }[], seq: number): boolean {
  const marker = wakeMarker(seq).trimEnd();
  return recent.some(
    (m) =>
      m.role === "user" &&
      (m.text.includes(`${marker} `) || m.text.includes(`${marker}\n`) || m.text.endsWith(marker)),
  );
}

/** 送りかけの目印が会話に出るまで同じ連番で送り直す (submit の drop は結果に出ないことがある) */
export async function confirmWake(
  caps: Caps,
  hubUrl: string,
  now: number = Date.now(),
): Promise<{ confirmed: boolean; resent: boolean; gaveUp: boolean }> {
  const out = { confirmed: false, resent: false, gaveUp: false };
  const q = wq();
  const recent = caps.recentMessages
    ? await caps.recentMessages(WAKE_CHECK_MESSAGES).catch(() => null)
    : null;
  // ツールの結果に載せた人間の発言の確かめ
  if (recent) {
    const carried = q.items.filter((e) => (e.carriedSeqs ?? []).some((s) => markerSeen(recent, s)));
    if (carried.length > 0) {
      const done = new Set(carried.map((e) => e.key));
      q.items = q.items.filter((e) => !done.has(e.key));
      await finishDelivery(caps, hubUrl, carried);
    }
  }
  const inflight = q.inflight;
  if (!inflight) return out;
  if (!caps.recentMessages) {
    q.inflight = null;
    await finishDelivery(caps, hubUrl, inflight.events);
    return out;
  }
  if (recent && markerSeen(recent, inflight.seq)) {
    q.inflight = null;
    markHandled(inflight.events, now);
    await finishDelivery(caps, hubUrl, inflight.events);
    out.confirmed = true;
    return out;
  }
  if (now - inflight.lastAt < WAKE_REDELIVER_MS) return out;
  // ターンの途中は渡した文が会話に入るのを待っている (送り直すと二重になる)
  if (state.conductorWorking) return out;
  if (inflight.attempts >= WAKE_MAX_ATTEMPTS) {
    q.inflight = null;
    out.gaveUp = true;
    await finishDelivery(caps, hubUrl, inflight.events, "failed");
    await hubPost(caps.fetch, hubUrl, "/v1/events", {
      type: "console.delivery_failed",
      payload: {
        seq: inflight.seq,
        attempts: inflight.attempts,
        message_ids: inflight.events.flatMap(messageIdsOf),
      },
    }).catch(() => undefined);
    await persistWakeQueue(caps);
    return out;
  }
  const submit =
    inflight.asUser && caps.promptSubmitAsUser ? caps.promptSubmitAsUser : caps.promptSubmit;
  await submit(inflight.text).catch(() => undefined);
  q.inflight = { ...inflight, attempts: inflight.attempts + 1, lastAt: now };
  await persistWakeQueue(caps);
  out.resent = true;
  return out;
}

/** ツールの結果に添えた文は会話の読み返しに出ないことがあるため、返事を届いた証にする */
export async function confirmByReply(
  caps: Caps,
  hubUrl: string,
  ids: readonly string[],
): Promise<number> {
  const want = new Set(ids);
  const q = wq();
  let confirmed = 0;
  const hit = q.items.filter((e) => messageIdsOf(e).some((id) => want.has(id)));
  if (hit.length > 0) {
    const keys = new Set(hit.map((e) => e.key));
    q.items = q.items.filter((e) => !keys.has(e.key));
    await finishDelivery(caps, hubUrl, hit);
    confirmed += hit.length;
  }
  if (q.inflight?.events.some((e) => messageIdsOf(e).some((id) => want.has(id)))) {
    const events = q.inflight.events;
    confirmed += events.filter((e) => e.messageId).length;
    q.inflight = null;
    await finishDelivery(caps, hubUrl, events);
  }
  if (confirmed > 0) await persistWakeQueue(caps);
  return confirmed;
}

/** 並べて呼んだ道具の context は1つを残して捨てられることがあるので、目印が出るまで載せ直す */
export async function carryHumanForToolContext(
  caps: Caps,
  hubUrl: string,
  now: number = Date.now(),
): Promise<string | null> {
  await confirmWake(caps, hubUrl, now).catch(() => undefined);
  const q = wq();
  const humans = q.items.filter((e) => e.category === "human");
  if (humans.length === 0) return null;
  const first = humans.some((e) => (e.carriedSeqs ?? []).length === 0);
  const seq = q.seq + 1;
  q.seq = seq;
  const keys = new Set(humans.map((e) => e.key));
  q.items = q.items.map((e) =>
    keys.has(e.key) ? { ...e, carriedSeqs: [...(e.carriedSeqs ?? []), seq] } : e,
  );
  // context が捨てられても返事のガードが止められるよう、未返事として控える
  markUnanswered(
    humans.flatMap((e) =>
      messageIdsOf(e).map((id) => ({ id, action: humanHead(e), ref: null, text: null })),
    ),
  );
  const text = composeWakeText(seq, humans, [], now);
  await persistWakeQueue(caps);
  // 載せ直しは数えない (Conductor が文脈を読み直すのはターンの初めだけ)
  if (first) {
    await recordWake(caps, hubUrl, {
      at: now,
      seq,
      trigger: "human",
      route: "context",
      events: humans,
      chars: text.length,
    });
  }
  return text;
}

function humanHead(e: WakeEvent): string {
  return e.text.replace(/^\([^)]*\)\s*/, "").split("\n")[0] ?? "";
}
