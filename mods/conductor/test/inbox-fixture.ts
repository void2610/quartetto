import { consoleReceiver } from "../monitor/console.js";
import type { Caps, HubFetch } from "../src/caps.js";
import { receiveInbox } from "../src/session-inbox.js";
import { state } from "../src/state.js";

export function inboxPage(rows: unknown[], after = 0, at = Date.now()) {
  const items = rows.map((row, index) => ({
    seq: index + 1,
    message: {
      attachments: [],
      source: "console",
      created_at: new Date(at).toISOString(),
      ...(row as object),
    },
  }));
  return { items: items.filter((item) => item.seq > after), more: false };
}

export async function deliverFromMonitor(
  caps: Caps,
  hubUrl: string,
  rows: { id: string; action: string; ref: string | null; text: string | null }[],
) {
  const messages = inboxPage(rows);
  const notices: unknown[] = [];
  const json = (body: unknown) => ({ status: 200, ok: true, text: JSON.stringify(body) });
  const fetch: HubFetch = async (url, init) => {
    if (url.includes("/console/messages?"))
      return json({ items: messages.items.map((item) => item.message) });
    if (url.includes("/monitor/messages/")) {
      await caps.fetch(url, init);
      const id = url.split("/").at(-1);
      const message = messages.items.find(
        (item) => (item.message as { id?: string }).id === id,
      )?.message;
      notices.push({
        seq: state.inboxAfter + notices.length + 1,
        message,
        note: JSON.parse(String(init.body)).note,
      });
      return json({ accepted: true });
    }
    if (url.includes("/inbox/receive")) return json({ items: notices, more: false });
    return caps.fetch(url, init);
  };
  state.sessionId = "test-reader";
  await consoleReceiver({ ...caps, fetch }, hubUrl, "test-monitor")();
  return receiveInbox({ ...caps, fetch }, hubUrl);
}
