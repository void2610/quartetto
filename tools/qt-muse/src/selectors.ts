// MU-06: 要素の指定はボタンの役割や表示文字列でまとめ、ここに集約する。
// Muse の Web 画面 (muse.ai) の実物に合わせて調整する場所はここだけ。
export interface RoleSelector {
  role: "button" | "textbox" | "link" | "combobox";
  name: string;
}

export const MUSE_BASE_URL = "https://muse.ai";

export const SELECTORS = {
  /** 新しいタスク (チャット) を始めるボタン */
  newTask: { role: "button", name: "New chat" } as RoleSelector,
  /** 指示を入力する欄 */
  goalInput: { role: "textbox", name: "Message" } as RoleSelector,
  /** 送信ボタン */
  send: { role: "button", name: "Send" } as RoleSelector,
  /** 実行を止めるボタン (表示されていれば実行中) */
  stop: { role: "button", name: "Stop" } as RoleSelector,
  /** 承認依頼の許可ボタン */
  approvalAllow: { role: "button", name: "Allow" } as RoleSelector,
  /** 承認依頼の文面を含む要素の CSS */
  approvalContainerCss: "[data-approval-request]",
  /** 会話の発言要素の CSS */
  messageCss: "[data-message]",
  /** アシスタントの最後の発言の CSS */
  lastAssistantCss: "[data-message][data-role='assistant']",
} as const;
