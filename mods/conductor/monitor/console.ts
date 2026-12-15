import type { ConsoleMessage } from "@quartetto/core/pure/console";
import type { Caps } from "../src/caps.js";
import { describeTaskWorkers } from "../src/console-check.js";
import { interruptTaskWorkers } from "../src/console-stop.js";
import { hubGet, hubPost } from "../src/hub-client.js";
import { noteConversation } from "../src/organizer.js";
import { consoleUtterance } from "../src/utterances.js";

async function respond(caps: Caps, hubUrl: string, msg: ConsoleMessage) {
  if (!msg.ref) return {};
  const target = { id: msg.id, ref: msg.ref, created_at: msg.created_at };
  if (msg.action === "check") {
    const result = await describeTaskWorkers(caps, hubUrl, target);
    return { reply: result.reply, note: result.infoLine };
  }
  if (msg.action === "stop") {
    const result = await interruptTaskWorkers(caps, hubUrl, target);
    return {
      reply: result.reply,
      interrupt: result.interrupt,
      note: `人間が「止める」を押しました。${result.wakeNote}`,
    };
  }
  return {};
}

// 通知と定期確認の両方から呼ばれても、停止操作を同時に二度実行しない。
export function consoleReceiver(caps: Caps, hubUrl: string, owner: string) {
  let current: Promise<void> | undefined;
  let requested = false;
  const drain = async () => {
    do {
      requested = false;
      const { items } = (await hubGet(caps.fetch, hubUrl, "/v1/console/messages", {
        pending: "1",
      })) as { items: ConsoleMessage[] };
      for (const msg of items) {
        if (msg.source !== "console") continue;
        const response = await respond(caps, hubUrl, msg);
        const result = (await hubPost(caps.fetch, hubUrl, `/v1/monitor/messages/${msg.id}`, {
          owner,
          ...response,
        })) as { accepted: boolean };
        if (result.accepted && consoleUtterance(msg))
          noteConversation({ humanAt: Date.parse(msg.created_at) });
      }
    } while (requested);
  };
  return () => {
    requested = true;
    current ??= drain().finally(() => {
      current = undefined;
    });
    return current;
  };
}
