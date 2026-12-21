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

// メインチャットや別のサイトに担当中の指示を送らない。
export function isMuseThread(url: unknown): url is string {
  return typeof url === "string" && /^https:\/\/muse\.ai\/thread\/[a-zA-Z0-9-]+\/?$/.test(url);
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
