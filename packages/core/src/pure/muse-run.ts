import { isValidId } from "./ids.js";

// Muse の画面ではログイン中の利用者が送った文だけに「自分:」が付く。
export function isMuseOutgoingMessage(message: string): boolean {
  return message.trimStart().startsWith("自分:");
}

export interface MuseRun {
  lease_id: string;
  task_id: string;
  args: string[];
}

// 送信直後の画面は会話が作られる前に /thread/new を表示する。これは会話の ID ではなく、
// 開き直すと空の新しいサイドチャットになるため、送信先として記録しない。
const MUSE_PLACEHOLDER_THREADS = new Set(["new"]);

function museThreadId(url: unknown): string | null {
  if (typeof url !== "string") return null;
  return /^https:\/\/muse\.ai\/thread\/([a-zA-Z0-9-]+)\/?$/.exec(url)?.[1] ?? null;
}

// メインチャットや別のサイトに担当中の指示を送らない。
export function isMuseThread(url: unknown): url is string {
  const id = museThreadId(url);
  return id !== null && !MUSE_PLACEHOLDER_THREADS.has(id.toLowerCase());
}

/** 会話が作られる前の仮の URL (/thread/new)。送信済みかどうかの根拠にはならない */
export function isMusePlaceholderThread(url: unknown): url is string {
  const id = museThreadId(url);
  return id !== null && MUSE_PLACEHOLDER_THREADS.has(id.toLowerCase());
}

export function parseMuseRun(text: string): MuseRun {
  let data: Partial<MuseRun> | null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  if (
    !data ||
    typeof data.lease_id !== "string" ||
    !isValidId("lease", data.lease_id) ||
    typeof data.task_id !== "string" ||
    !isValidId("task", data.task_id) ||
    !Array.isArray(data.args) ||
    !data.args.length ||
    !data.args.every((s) => typeof s === "string")
  )
    throw new Error("Muse の起動依頼が不正です");
  return { lease_id: data.lease_id, task_id: data.task_id, args: data.args };
}

// 操作先が送信前に止まったと証明できる分類だけを共有する。ブラウザの例外文からは判定しない。
export const MUSE_NOT_SENT = {
  profile_busy: "Muse のブラウザの順番待ちが時間切れになりました",
  controller_stopped: "Muse の操作が送信前に終了しました",
  browser_start: "Muse のブラウザを起動できませんでした",
  navigation: "Muse の画面を開けませんでした",
  sign_in_required: "Muse へのログインが必要です",
  new_side_chat: "新しいサイドチャットを開けませんでした",
  composer: "新しいサイドチャットに指示を入力できませんでした",
} as const;
export type MuseNotSentReason = keyof typeof MUSE_NOT_SENT;
// 呼び出し側が、時間を置いて送り直せばよいか、操作先の端末で人の対応が要るかを判断するための分類
export const MUSE_NOT_SENT_ACTION: Record<MuseNotSentReason, "resend_later" | "host_action"> = {
  profile_busy: "resend_later",
  controller_stopped: "resend_later",
  browser_start: "host_action",
  navigation: "resend_later",
  sign_in_required: "host_action",
  new_side_chat: "resend_later",
  composer: "resend_later",
};
export function isMuseNotSentReason(reason: unknown): reason is MuseNotSentReason {
  return typeof reason === "string" && Object.hasOwn(MUSE_NOT_SENT, reason);
}

export class MuseNotSent extends Error {
  constructor(
    readonly reason: MuseNotSentReason,
    readonly lease_id: string,
    readonly task_id: string,
  ) {
    super(`muse_not_sent:${reason}`);
  }
}
