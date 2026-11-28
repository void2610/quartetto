// MU-06: 要素の指定はボタンの役割や表示文字列でまとめ、ここに集約する。
// 2026-11-28 に muse.ai の実画面 (日本語 UI) で確認した値。
export const MUSE_BASE_URL = "https://muse.ai";

export const SELECTORS = {
  /** 新しいサイドチャットを始めるボタン (タスクの開始) */
  newSideChatNames: ["新しいサイドチャット", "New side chat"],
  /** 入力欄は textarea で aria-label が「メッセージ」 */
  composerLabels: ["メッセージ", "Message"],
  /** 会話の発言バブル */
  bubbleCss: ".hatch-chat-groupable-bubble",
  /** 人間の発言バブルの class の目印 (FIX-24 の役割判定) */
  userBubbleMarker: "bg-chat-user-bubble",
  /** Muse の本文 (markdown) の目印。これを持つバブルが Muse の発言で、持たない
   *  エージェント側のバブルはツール等のカードとして扱う (FIX-24 差し戻し対応。
   *  カードのバブルも --hatch-agent-bubble-bg を含むため class では分けられない) */
  proseSelector: ".prose",
  /** 会話一覧の各行 (FIX-21 の list 用。行はリンクではなく role=button の div) */
  threadRowCss: '[data-testid="hatch-thread-row"]',
  /** サイドチャット一覧のパネルを開く要素の aria-label */
  sideChatsLabel: "サイドチャット",
  /** 実行中に出る停止ボタンの名前 (部分一致で探す) */
  stopNamePart: "停止",
  /** 生成中は最後の発言の markdown 要素に付く属性 */
  streamingSelector: '[data-hatch-markdown-streaming="true"]',
  /** 承認依頼のボタン候補 (動詞形で探す。素の「承認」「許可」は別 UI にもある) */
  approvalNameParts: ["承認する", "許可する"],
} as const;
