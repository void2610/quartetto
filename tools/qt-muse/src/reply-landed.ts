/** 送った文の最初の行 (先頭 40 文字) が、会話の末尾 tail 件のバブルに現れたか */
export function replyLanded(bubbleTexts: readonly string[], sent: string, tail = 5): boolean {
  const head =
    sent
      .split("\n")
      .map((line) => line.trim())
      .find(Boolean)
      ?.slice(0, 40) ?? "";
  if (!head) return false;
  return bubbleTexts.slice(-tail).some((t) => t.includes(head));
}

import type { RawWindow } from "./driver.js";

/** 送信前の末尾より後ろに増えた本人の発言だけを候補にする。 */
export function freshHumanReply(
  baseline: readonly string[],
  window: RawWindow,
  sent: string,
): boolean {
  const anchor = baseline.at(-1);
  const split = anchor ? window.order.indexOf(anchor) : -1;
  if (split < 0) return false;
  const normalized = (text: string) => text.trim().replace(/\s+/g, " ");
  const expected = normalized(sent);
  if (!expected) return false;
  const known = new Set(baseline);
  return window.order.slice(split + 1).some((id) => {
    if (known.has(id)) return false;
    const rows = window.raw.filter(
      (b) =>
        b.itemId === id && (b.messageRole === "user" || (b.messageRole === null && b.userMarker)),
    );
    return normalized(rows.map((b) => b.text).join("\n")) === expected;
  });
}
