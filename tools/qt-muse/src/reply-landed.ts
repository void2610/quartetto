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
