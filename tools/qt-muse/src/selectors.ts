// MU-06: 要素の指定はボタンの役割や表示文字列でまとめ、ここに集約する。
// 2026-11-28 に muse.ai の実画面 (日本語 UI) で確認した値。
export const MUSE_BASE_URL = "https://muse.ai";

export const SELECTORS = {
  /** 新しいサイドチャットを始めるボタン (タスクの開始) */
  newSideChatNames: ["新しいサイドチャット", "New side chat"],
  /** 同じボタンの data-testid (言語に左右されない) */
  newSideChatCss: '[data-testid="hatch-chat-compose"]',
  /** 入力欄は textarea で aria-label が「メッセージ」 */
  composerLabels: ["メッセージ", "Message"],
  /** 会話の発言バブル */
  bubbleCss: ".hatch-chat-groupable-bubble",
  /** 会話のスクロール領域。flex-col-reverse で、scrollTop は末尾が 0、遡ると負になる (2026-12-06 実測) */
  chatScrollCss: "#hatch-chat-scroll",
  /** 発言1件を包む要素。data-message-role に user / assistant が入る (2026-12-06 実測) */
  messageItemCss: "[data-message-item]",
  /** 貼られた画像・生成された画像のバブル。文を持たないボタンで、押すと拡大表示が開く */
  mediaBubbleCss: '[data-pel-click="chat_media_click"]',
  /** 画像の拡大表示。元の大きさの画像はこの中にある */
  mediaLightboxCss: '[role="dialog"][data-hatch-media-lightbox="true"]',
  /** 人間の発言バブルの class の目印 (FIX-24 の役割判定) */
  userBubbleMarker: "bg-chat-user-bubble",
  /** Muse の本文 (markdown) の目印。これを持つバブルが Muse の発言で、持たない
   *  エージェント側のバブルはツール等のカードとして扱う (FIX-24 差し戻し対応。
   *  カードのバブルも --hatch-agent-bubble-bg を含むため class では分けられない) */
  proseSelector: ".prose",
  /** 会話一覧の各行 (FIX-21 の list 用。行はリンクではなく role=button の div) */
  threadRowCss: '[data-testid="hatch-thread-row"]',
  /** 開いているスレッドの行 (一覧で aria-current="page" が付く) */
  currentThreadRowCss: '[data-testid="hatch-thread-row"][aria-current="page"]',
  /** アーカイブできないメインのスレッドの題名 */
  mainChatTitles: ["メインチャット", "Main chat"],
  /** 行のメニュー (contextmenu で開く) のアーカイブの項目。並びは ピン留め・名前を変更・アーカイブ・削除 (2026-12-03 実測) */
  archiveMenuNames: ["アーカイブ", "Archive"],
  /** アーカイブを押したあとに、これを含むダイアログが出たら押さずに止める */
  deleteWords: ["削除", "Delete"],
  /** サイドチャット一覧のパネルを開く要素の aria-label */
  sideChatsLabel: "サイドチャット",
  sideChatsCss: '[aria-label="サイドチャット"],[aria-label="Side chats"]',
  outgoingItemCss: '[data-message-item][data-message-role="user"]',
  /** 会話入力欄の停止ボタン。活動パネルの「タスクを停止」とは別。 */
  composerStopCss: '[data-testid="hatch-composer-stop-button"]',
  /** 生成中は最後の発言の markdown 要素に付く属性 */
  streamingSelector: '[data-hatch-markdown-streaming="true"]',
  /** 入力欄の上に出る承認カード (2026-12-12 実測)。同じ testid の背景承認バナー (審査だけ、2026-12-13 実測) は除く */
  approvalCardCss:
    '[data-testid="hatch-inline-approval-card"]:not([data-hatch-background-approval-surface="true"])',
  /** 同じ testid の背景の形。審査だけのバナーと、ボタン対のある本物の求めの両方があるため分けて読む */
  backgroundApprovalCardCss:
    '[data-testid="hatch-inline-approval-card"][data-hatch-background-approval-surface="true"]',
  /** 承認カードの主ボタン (2026-12-12 実測: 「このタスクに許可」に付く印。「常に許可」には付かない) */
  approvalPrimaryCss: '[data-hatch-approval-primary-action="true"]',
  /** 承認依頼のボタン候補 (動詞形で探す。素の「承認」「許可」は別 UI にもある。接続の許可のカードは「一度だけ許可」。
   *  ブラウザを開く承認は「このタスクに許可／常に許可／許可しない」で、通常の承認では「常に許可」を押さない) */
  approvalNameParts: ["このタスクに許可", "承認する", "許可する", "一度だけ許可", "Allow once"],
  /** 全体の一致で探す承認のボタン。ブラウザのログインの許可のカードは素の「許可」で、「このサイトで常に許可」は押さない (2026-12-08 実測) */
  approvalExactNames: ["許可", "Allow"],
  /** ドメインを指定した承認だけで押す、そのドメインを常に許すボタン (2026-12-09 実測) */
  approvalSiteExactNames: ["このサイトで常に許可"],
  /** 許可のカードで断るボタンの候補。許可する と対で出る (2026-11-30 実測) */
  denyNameParts: ["許可しない", "承認しない", "拒否する"],
  /** MU-20: 右のパネル。2026-11-29 に実画面で確認した値 */
  statusPanelCss: '[data-testid="hatch-status-panel-sliding-surface"]',
  /** 活動の一覧の項目は時刻 (tabular-nums) を持つボタン */
  activityItemCss: "button:has(.tabular-nums)",
  /** 完了した項目のアイコン (丸の中のチェック) の path の書き出し。進行中は別の絵 */
  activityDoneIconPrefix: "M15.79 7.66",
  /** スレッドに作業が無いとき、アバターの下に出る表示 */
  panelIdleStatuses: ["リンク済み", "Linked"],
  /** VM への接続を張り直している間の表示。作業中かどうかは分からない */
  panelUnknownStatusParts: ["接続中", "Connecting"],
  /** 項目を押すと開く詳細 */
  dialogCss: '[role="dialog"]',
  /** 左下の「…」(設定などを開くボタン) */
  dockMoreCss: '[data-testid="hatch-dock-more"]',
  /** 設定メニューの項目名 */
  settingsNames: ["設定", "Settings"],
  /** 設定ダイアログの利用状況の見出し */
  usageHeadings: ["利用状況", "Usage"],
  /** 詳細の読み込み中に出る文字 */
  loadingTextParts: ["読み込み中", "Loading"],
  /** ライブラリのシステムファイルのツリーの行 (2026-12-09 実測) */
  fileRowCss: "div[role='button']",
  /** ファイル行の名前の要素 (この要素の表示位置でツリーの深さが分かる) */
  fileNameCss: "div.min-w-0",
  /** フォルダの中身を読み込み中の行の印 (アイコンがこの svg に替わる) */
  fileLoadingCss: 'svg[data-visualcompletion="loading-state"], svg[class*="animate-spin"]',
  /** ファイル表示ダイアログの「その他のアクション」ボタン */
  fileActionsLabel: "その他のアクション",
  /** 動画・画像の表示 (ライトボックス) の「その他のオプション」ボタン */
  fileOptionsLabel: "その他のオプション",
  /** 表示のメニューを開くボタンの候補 (編集ダイアログとライトボックスで名前が違う) */
  fileMenuLabels: ["その他のアクション", "その他のオプション"],
  /** 表示のメニューのダウンロードの項目 (編集ダイアログ)。PDF でない方 */
  downloadMenuName: "ダウンロード",
  /** ライトボックスのメニューのダウンロードにあたる項目 */
  saveMenuName: "保存",
  /** その他のアクションのメニューの削除 */
  deleteMenuName: "削除",
  /** 削除の確認ダイアログの確定ボタン */
  deleteConfirmName: "削除する",
  /** システムファイル画面のアップロード用のファイル入力 */
  fileInputCss: 'input[type="file"]',
} as const;
