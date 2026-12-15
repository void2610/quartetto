import type { Caps } from "./caps.js";
import { state } from "./state.js";
import { confirmByReply } from "./wake-delivery.js";

export function shownMessages() {
  return state.unansweredConsole.items.map((m) => m.id);
}

// 応答の保存中に届いた次の発言を、その応答で処理済みにしない。
export async function confirmReplies(caps: Caps, hubUrl: string, ids: string[]) {
  if (!ids.length) return;
  const shown = new Set(ids);
  const guard = state.unansweredConsole;
  const items = guard.items.filter((m) => !shown.has(m.id));
  state.unansweredConsole = { items, callsSince: items.length ? guard.callsSince : 0 };
  await confirmByReply(caps, hubUrl, ids);
}
