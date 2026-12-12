/** 会話の一番下からこの距離以内にいれば「一番下を見ている」とする (FIX-52) */
export const NEAR_BOTTOM_PX = 80;

export function isNearBottom(
  el: { scrollTop: number; scrollHeight: number; clientHeight: number },
  threshold = NEAR_BOTTOM_PX,
): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
}

/** 会話の最後の項目の変化の検知キー。件数ではなく id と本文の長さと添付の数で見る (FIX-52: 50 件で切っても、返事が伸びても検知できる) */
export function conversationTailKey(
  items: readonly {
    id: string;
    text?: string | null;
    attachments?: unknown[];
    local_attachment_urls?: string[];
  }[],
): string {
  const last = items[items.length - 1];
  if (!last) return "";
  const attachments = (last.attachments?.length ?? 0) + (last.local_attachment_urls?.length ?? 0);
  return `${last.id}:${last.text?.length ?? 0}:${attachments}`;
}

/** 自分が送った直後の項目か (必ず一番下へ追従する) */
export function isOwnSendingItem(item: { id: string; send_state?: string } | undefined): boolean {
  return !!item && (item.send_state === "sending" || item.id.startsWith("local_"));
}

/** 新しいメッセージの札の件数の変化 (ChatNewMessages.dc.html) */
export type NewMessageCountChange =
  | {
      kind: "tail";
      /** 最後の項目が別の項目に替わったか。同じ項目の本文が伸びただけなら false */
      isNewItem: boolean;
      /** 新しい最後の項目が Conductor の発言 (reply) か */
      isConductor: boolean;
      /** 下の方 (一番下から NEAR_BOTTOM_PX 以内) にいるか */
      nearBottom: boolean;
      /** 自分が送った直後の項目か */
      ownSending: boolean;
    }
  | { kind: "returned-to-bottom" };

/**
 * 札に出す件数。N は一番下を離れてから届いた Conductor のメッセージの数。
 * 下の方で届けば自動で送るので数えず、同じ項目が伸びただけでも数えない。
 * 自分が送ったときと一番下に戻ったときは 0 に戻す。
 */
export function nextNewMessageCount(count: number, change: NewMessageCountChange): number {
  if (change.kind === "returned-to-bottom") return 0;
  if (change.ownSending) return 0;
  if (!change.isNewItem) return count;
  if (change.nearBottom) return 0;
  return change.isConductor ? count + 1 : count;
}

/** Enter の扱い (CN-24 (6)): 変換の確定は無視し、細かいポインタの端末だけ Enter で送る */
export function enterKeyAction(
  e: { key: string; shiftKey: boolean; isComposing?: boolean; keyCode?: number },
  pointerFine: boolean,
): "send" | "newline" | "ignore" {
  if (e.isComposing || e.keyCode === 229) return "ignore";
  if (e.key !== "Enter") return "ignore";
  return !e.shiftKey && pointerFine ? "send" : "newline";
}
