import { type ConsoleConversationItem, messageDeliveryState } from "@quartetto/core/pure/console";
import { resolveAdapterKind, workerProfile } from "@quartetto/core/pure/worker-profile";
import { runnerProfile } from "@quartetto/core/pure/worker-target";
import { formatHm } from "./view-format.js";

/** CN-14: 送信の直後に読み直しを待たず一覧へ足すための楽観的な1件 */
/** 送信直後の楽観的な吹き出し。添付は blob URL のサムネイルで出し、送信の成否を持つ */
export interface LocalConversationItem extends ConsoleConversationItem {
  local_attachment_urls?: string[];
  send_state?: "sending" | "failed";
  send_error?: string;
}

/** 判断待ちのカードから送った返信の結果 (client.tsx が送り、カードが表示する) */
export interface TaskNoteSent {
  state: "sending" | "sent" | "failed";
  text: string;
  error?: string;
}

/** カードに出す送信の結果の1行 */
export function taskNoteSentLabel(sent: TaskNoteSent): string {
  if (sent.state === "sending") return `送っています：「${sent.text}」`;
  if (sent.state === "failed")
    return `送れませんでした（${sent.error ?? "理由不明"}）。もう一度送ってください`;
  return `送りました：「${sent.text}」。Conductor に届くと会話に出ます`;
}

/** 判断待ちのカードの「完了にする」を Conductor へ伝えた結果 (client.tsx が送り、カードが表示する) */
export interface TaskGoSent {
  state: "sending" | "sent" | "failed";
  error?: string;
}

/** カードに出す「完了にする」の結果の1行。押した直後から伝えたと出し、二度押させない */
export function taskGoSentLabel(sent: TaskGoSent): string {
  if (sent.state === "failed")
    return `伝えられませんでした（${sent.error ?? "理由不明"}）。もう一度押してください`;
  return "Conductor に完了を伝えました";
}

/** Console の「止める」を出してよい lease か。エージェントの kind で決める */
export function canInterruptLease(
  lease: { agent_id: string | null; external_ref?: Record<string, unknown> } | null | undefined,
  agents: readonly { id: string; kind: string }[] | undefined,
): boolean {
  if (!lease) return false;
  const kind = (agents ?? []).find((a) => a.id === lease.agent_id)?.kind;
  if (!kind) return false;
  const profile = lease.external_ref?.runner_request_id
    ? runnerProfile(kind)
    : workerProfile(resolveAdapterKind(kind, kind));
  return profile?.interrupt === true;
}

/** 担当の欄の「止める」「現状確認」。どちらも mod がその場で処理し、押した発言への返事を会話に出す */
export type WorkerAction = "stop" | "check";

/** 「止める」「現状確認」を送った結果 (client.tsx が qt-task-worker-sent で知らせる) */
export interface TaskWorkerSent {
  action: WorkerAction;
  state: "sending" | "sent" | "failed";
  /** 送った発言の id。mod の返事の in_reply_to と突き合わせて、押せる形に戻す */
  messageId?: string | null;
  error?: string;
}

/** 押したボタンの文言と、下に出す1行。「済んだ」(taskGoSentLabel) と同じ出し方にする */
export function taskWorkerButtonLabel(action: WorkerAction, locked: boolean): string {
  if (action === "stop") return locked ? "伝えました" : "止める";
  return locked ? "確かめています" : "現状確認";
}

export function taskWorkerSentLabel(sent: TaskWorkerSent): string {
  if (sent.state === "failed")
    return `伝えられませんでした（${sent.error ?? "理由不明"}）。もう一度押してください`;
  if (sent.action === "stop") return "止めるよう伝えました。止めた結果は会話に出ます";
  return "確かめています。結果は会話に出ます";
}

/** 送った直後から mod の返事が会話に届くまで押せなくする。失敗したら、または返事が届いたら押せる */
export function taskWorkerLocked(
  sent: TaskWorkerSent | null | undefined,
  conversation: readonly { kind: string; in_reply_to?: string | null }[],
): boolean {
  if (!sent || sent.state === "failed") return false;
  if (sent.state === "sending") return true;
  if (!sent.messageId) return false;
  return !conversation.some((i) => i.kind === "reply" && i.in_reply_to === sent.messageId);
}

/** 同じタスクの go を、送っている間と送った後は通さない。送れなかったときだけ戻す */
export function createGoGuard(): { begin(ref: string): boolean; fail(ref: string): void } {
  const started = new Set<string>();
  return {
    begin(ref) {
      if (started.has(ref)) return false;
      started.add(ref);
      return true;
    },
    fail(ref) {
      started.delete(ref);
    },
  };
}

export function optimisticMessage(
  text: string,
  now: Date,
  attachmentUrls: string[] = [],
): LocalConversationItem {
  return {
    kind: "message",
    id: `local_${now.getTime()}`,
    text,
    created_at: now.toISOString(),
    action: "note",
    ref: null,
    picked_at: null,
    source: "console",
    local_attachment_urls: attachmentUrls,
    send_state: "sending",
  };
}

/**
 * 伝言の配達の段階の説明文。画面では文字ではなくアイコンで示し (ui.tsx の MessageBubble)、
 * この文はアイコンの title と aria-label にだけ使う。
 * 3段階 (送信済み → 受け取り（Hub）→ Conductor に届いた) と、遅れ・失敗を出す
 */
export function messageDeliveryLabel(
  item: Pick<
    ConsoleConversationItem,
    "created_at" | "picked_at" | "delivered_at" | "delivery_failed_at"
  >,
  now: Date,
): { text: string; kind: "delivered" | "failed" | "overdue" | "picked" | "sent" } {
  const state = messageDeliveryState(item, now);
  switch (state) {
    case "delivered":
      return {
        text: `送信済み → 受け取り（Hub）→ Conductor に届いた ${formatHm(item.delivered_at as string)}`,
        kind: "delivered",
      };
    case "failed":
      return { text: "届けられませんでした", kind: "failed" };
    case "overdue":
      return { text: "まだ Conductor に届いていません", kind: "overdue" };
    case "picked":
      return { text: "送信済み → 受け取り（Hub）", kind: "picked" };
    default:
      return { text: "送信済み", kind: "sent" };
  }
}

export interface LocalSendState {
  items: LocalConversationItem[];
  error: string | null;
}
