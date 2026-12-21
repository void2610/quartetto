# qt-muse の機能と画面の対応

現在の起動方法、権限の扱い、コマンドの使い方は [qt-muse の手順](README.md) を参照。以下は画面を調べた時点の記録で、設定の一覧は記録が残る範囲を掲載する。

`qt-muse record` (2026-12-09、ログイン済みプロファイルで実画面を記録) で得た画面と操作の対応表。
記録は方式・パス (ID は `{id}`)・本文の鍵の形・応答の状態だけを含み、値は含まない。

## 全画面に共通する通信

| 操作 | API | qt-muse のコマンド |
|---|---|---|
| 画面の表示 (SPA の文書) | GET `/` / `/feed` / `/ideas` / `/goals` / `/library...` (200) | 各コマンドが内部で開く |
| VM・エージェントとの通信 | WebSocket `/v1/noise` (バイナリの暗号化チャネル。チャット・目標・ファイル等の中身はすべてこれで届く) | DOM のみ (submit / status / history / panel / files が画面経由で使う) |
| VM の起動 | POST `/api/hatch/vm/wake` | `qt-muse api POST /api/hatch/vm/wake` |
| 同意の状態 | GET `/api/consent/status` | `qt-muse api GET /api/consent/status` |
| 招待 | GET `/api/hatch/invite` / GET `/api/hatch/feature-invites/mine` | `qt-muse api GET /api/hatch/invite` など |
| リンクのシム情報 | GET `/api/hatch/trpc/links.getLinkShimInfo` | `qt-muse api GET /api/hatch/trpc/links.getLinkShimInfo` |
| プロモーション状態 | POST `/api/hatch/promotion-status?key` | `qt-muse api POST /api/hatch/promotion-status` |
| 計測・マーケティング | POST `/api/falco` / POST `/api/hatch/stateful-sharing` / POST `/api/marketing/x-marketing/pixel/context` | 包まない (画面の付随通信。api で生の呼び出しは可能) |

包んでいない操作はすべて `qt-muse api <METHOD> <path> [--body-file <file>]` で届く。

## サイドバー・チャット

| 画面・操作 | API | qt-muse のコマンド |
|---|---|---|
| 検索を開く | DOM のみ (WebSocket) | 包まない (記録のみ。開く操作は record が行う) |
| フィードを開く (`/feed`、フィードの指示を編集・エディション・ユニットのオプション) | DOM のみ (WebSocket) | 包まない (編集は変更を起こすため record では押さない) |
| アイデアを開く (`/ideas`、注目のアイデア・各アイデアの他のオプション) | DOM のみ (WebSocket) | 包まない (実行は submit に相当) |
| 目標を開く (`/goals`、目標のオプション・カテゴリ) | DOM のみ (WebSocket) | 包まない |
| ライブラリを開く (`/library` → `/library/artifacts`。スペース・ドキュメント・画像・動画・ポッドキャスト・システムファイルの切り替え) | DOM のみ (WebSocket) | システムファイルは `files` (下記)。ほかは包まない |
| スペースの一覧・スペースを作成 | DOM のみ | 包まない (作成は record では押さない) |
| メインチャット・サイドチャットの一覧 | DOM のみ | `list` |
| 新しいサイドチャット (指示を送る) | DOM のみ | `submit` |
| スレッドを開く (`/thread/{id}`) ・返信・停止 | DOM のみ | `status` / `history` / `reply` / `cancel` |
| 各スレッドの「その他のスレッドアクション」 (ピン留め・名前を変更・アーカイブ・削除) | DOM のみ | アーカイブは `archive`。削除は包まない (破壊的で、archive の誤爆対策と同じ理由) |
| 右のパネル (活動の一覧・項目の詳細) | DOM のみ | `panel` |
| 許可のカード (許可する・許可しない・このサイトで常に許可) | DOM のみ | `approve` / `approve --site <domain>` / `approve --auto-approve true` (Worker の status でも全種を自動承認、タスク単位や一度限りを優先) / `deny` |
| 使用量 | DOM のみ (設定の一般) | `usage`。ログインを求められたら `{"state":"sign_in_required"}`、送信がプロファイルを使っていれば `{"state":"busy"}` を出して止まる。Runner は前者をログインが必要な取得失敗とし、後者は失敗とせず次の巡回で測り直す |
| ブラウザの再起動 | プロセス・DOM | `restart`。プロファイルのロックを取って送信と重ならないようにし、そのプロファイルを開いたまま残ったブラウザを止め、起動の妨げになる印 (`Singleton*`) を消してから開き直す。`{"state":"restarted","stopped":<止めた数>,"sign_in":"signed_in"|"signed_out"}` を返す。Runner からは `qt-muse runner` に lease を持たない `{"op":"restart"}` を渡して同じ操作を行う |

## ファイル (ライブラリ → システムファイル、`/library/files`)

ホームのファイル (MEMORY.md・AGENTS.md など) とフォルダーのツリーが表示される。
HTTP の API は無く、一覧も中身も WebSocket の暗号化チャネルで届くため、すべて DOM で行う。

| 操作 | API | qt-muse のコマンド |
|---|---|---|
| 一覧 (フォルダーを展開して子を見る) | DOM のみ | `files ls --path <path>` |
| 中身を読む (表示を開き、そのメニューからダウンロードして正確なバイトを取り、書き出し先頭の説明注記だけ除く) | DOM のみ | `files cat --path <path>` |
| 中身をバイトのまま手元に取る (動画・画像など。注記は除かず、出力は `{path, out, bytes}` だけ) | DOM のみ | `files cat --path <path> --out <file>` |
| 置く (画面のファイル入力へアップロード。バイトのまま) | DOM のみ | `files put --path <path> --from <file>` |
| 消す (表示のメニューの「削除 → 削除する」) | DOM のみ | `files rm --path <path>` |

ダウンロードの経路は種類によらず同じで、行を押して表示を開き、表示のメニュー
(編集ダイアログでは「その他のアクション」、動画・画像のライトボックスでは「その他のオプション」)
から「ダウンロード」(ライトボックスでは「保存」) を押す。ファイルの行自体にはメニューは無い
(右クリックでも出ないことを実測)。
| ファイルの編集 (表示ダイアログはリッチテキスト編集) | DOM のみ | 包まない (書式が変わるため。書き換えは put で行う) |
| コピー・PDF でダウンロード・印刷 | DOM のみ | 包まない (api でも届かない WebSocket 側の操作) |

## 設定

設定はダイアログで、節の切り替えは DOM のみ。節を開いたときの固有の API は法的情報の
GET `/api/hatch/trpc/legal.getMuseTermsUrl` と、支払い用の GET `/api/checkout/stripe/publishable-key`
(全節で読まれる) だけだった。

| 画面・操作 | API | qt-muse のコマンド |
|---|---|---|
| 一般: アカウント (Meta アカウントへのリンク) | DOM のみ | 包まない (外部のサインイン) |
| 一般: 利用状況 (プラン・追加のトークン) | DOM のみ | `usage` |
| 一般: アップグレード | — | 包まない (プランの変更・支払い) |
| 一般: 言語・外観 (モード・テーマカラー) | DOM のみ | 包まない (api でも届かない。設定は WebSocket 側) |
| ブラウザー: 操作ごとの許可 (他のデバイスのブラウザー・ウェブサイト・認証情報・ダウンロード・アップロード・バックグラウンド同期) と「デフォルトにリセット」「クラウドブラウザーの Cookie をクリア」 | DOM のみ | 包まない (リセットとクリアは変更を起こすため record では押さない) |
| コネクター: 一覧・検索・連携する・見る | DOM のみ | 包まない (連携は外部のサインイン) |
| ウォレット: リンクを追加・Shop Pay を追加・事前承認済みの購入 | — | 包まない (支払い) |
| セキュアストレージ: 保存済みログインのサイト名とマスク済みユーザー名の一覧 | DOM のみ | 専用コマンドなし |
