# Quartetto Hub の MCP

[Issue #3](https://github.com/void2610/quartetto/issues/3) の Hub インターフェース。依頼・状態・lease の正本は Hub、実行と観測は Runner に置く。MCP を利用するクライアント、認証プロバイダー、通知受信サービスは交換できる。Hub にチャット製品・別の認可 Worker の連携は必須としない。

## 本番の公開口と権限

- `MCP_ENABLED=1` を設定するまで `/mcp` は 404。設定後の未認証 POST は 401。JSON-RPC over Streamable HTTP で応答する。SSE の待ち受けは実装していないため、GET は 405。初期化通知は本文なしの 202。
- HTTP の `Origin` があれば接続先自身のオリジンか、`MCP_CLIENT_ORIGINS` の明示的な HTTPS オリジンだけ許可する。ヘッドレスクライアントのようにヘッダーが無ければ、通常どおり資格情報を照合する。ブラウザ入力の許可先と、通知を送る許可先は別の設定。
- 認証は以下のどちらか一つを明示して使う。同時設定は許可しない。Hub の共通鍵、Cloudflare の権限は利用者に渡さない。
- `get_task_status` と `list_task_artifacts` は許可されたプロジェクトの状態と成果物の種別等だけを返す。ローカルパス、署名付き URL、会話、作業指示は返さない。
- 起動権限は初期状態では空。明示的に `start_client_id` を割り当てた主体に限り、既存の `EXTERNAL_START_CLIENTS` が重ねて許可する範囲で起動を受け付ける。OAuth の場合は `quartetto:start` も必要。HTTP 用の短時間の追加許可は MCP に引き継がない。受付 ID、割当、lease、重複防止は [外部受付](worker-starts.md#外部クライアントから依頼する) と共通。受付・起動・終了は別。

### 専用 Bearer（外部の認可サービス不要）

クライアントごとに32バイトの乱数をパディングなしの Base64url（43文字）にして、認証ヘッダー `Authorization: Bearer …` だけに渡す。Hub 側の `MCP_EVENTS_CLIENTS` にはその文字列の SHA-256 ダイジェストだけを保存する。次は設定形式の例。

```json
[{"id":"monitor","token_sha256":"<64 lowercase hex>","projects":["example-project"],"expires_at":"<UTC ISO timestamp>"}]
```

許可を削除、または期限が切れると、次回から照会・配信を停止する。同じ ID に新しいトークンを発行しても、古いトークンの購読は復活しない。購読は資格情報の期限を超えない。アクセスを停止しても公開口を待機させる場合は `MCP_ENABLED=1` のまま有効な許可を外す（401）。公開口を閉じるにはフラグを外す（404）。

### OAuth 2.1 / OIDC（任意）

OAuth が必要なクライアントの場合のみ既存の認可サーバーを接続する。Hub は [RFC 9728](https://www.rfc-editor.org/rfc/rfc9728) の情報と 401 チャレンジを返すリソースサーバーで、ログイン画面やトークンの発行は行わない。認可サーバー側で認可コードと PKCE（S256）、対象クライアントの登録、RFC 8707 の `resource` に対応した JWT アクセストークン発行を設定する。

`MCP_EVENTS_CLIENTS` は外し、`MCP_EVENTS_OAUTH` に以下を設定する。

```json
{"issuer":"https://identity.example.org","resource":"https://hub.example.org/mcp","jwks_uri":"https://keys.example.org/oauth/jwks","subjects":[{"sub":"example-subject","projects":["example-project"]}]}
```

- JWT は設定済み HTTPS JWKS の鍵だけで検証する。署名方式は RS256 / ES256。issuer は末尾のスラッシュも含め完全一致、audience は正確なリソース URL。発行時刻、有効期限を検証し、発行後1時間を超えるトークンは使わない。
- 読み取りには `quartetto:read` と、該当する `quartetto:project:<project-id>` が必要。トークンの署名済み権限と Hub の主体許可リストの積集合だけを許可する。公開メタデータはプロジェクト名を列挙しない。
- JWT は失効情報を毎回問い合わせる方式ではない。緊急時は認可サーバーだけでなく Hub 側の主体またはプロジェクト許可を外す。購読期限もトークンの期限を超えない。再購読には有効なトークンを使う。

## 通知

| イベント | 発生条件 |
| --- | --- |
| `task.completed` | Hub がタスクを実際に `done` に遷移させた時点。Runner の単体終了、レビュー待ち、取り消しは対象外 |
| `task.stalled` | `MCP_STALLED_EVENTS_ENABLED=1` の場合のみ。所有中の Runner が、同じ作業でアイドル状態を10分以上連続して確認。観測間隔が45秒を超える場合や、観測不能・コマンド動作中・入力待ちでは計測をリセット |

停滞は1 lease・同じ進展時刻につき一度。無通信を停滞とみなさず、通知で停止・再起動・lease 返却を行わない。本番では互換 Runner と該当アダプターを実際に導入し、確定アイドル報告が届くことを確認してから停滞を有効にする。Hub の導入だけでは本番の停滞通知は検収済みにならない。他の作業が実行中の Runner を更新・再起動しない。

イベント機能を広告するには `MCP_WEBHOOK_ORIGINS`（例 `["https://hooks.example.org","https://events.example.net"]`）と `MCP_EVENTS_ENCRYPTION_KEY`（別の32バイト乱数、標準 Base64）が両方必要。どちらかが無ければ読み取りツールだけ。通知の許可先は利用者に追加させず、管理者が制御下の信頼できる公開 HTTPS オリジンを完全一致で登録する。ワイルドカード・IP・ローカル名・別ポート・URL 資格情報・リダイレクトは拒否する。Cloudflare のグローバル fetch は公開ルーティングを使う（`global_fetch_strictly_public`）。通知 URL は同じ許可先と主体のプロジェクト権限を送信直前に再検証する。

1. 購読はプロジェクト ID 必須。初回は Standard Webhooks で署名した challenge を送り、照合後に購読を保存する。購読鍵は AES-GCM で暗号化し、更新時に変われば新しい鍵で再検証して最大5分は署名を併記する。マスター鍵交換時は再購読が必要。
2. イベントをタスク更新と同じ D1 トランザクションで記録し、配信待ちにする。購読前の履歴は再生しない。
3. 直後に対象だけを送信し、失敗・未送信分は既存の定期処理が回収する。両経路は同じ排他取得を使い、一度に最大16件。408/425/429/5xx と通信失敗だけを最大6回再送し、ID と本文は固定。HTTP 2xx の受付とクライアントでの実処理は別。
4. 解除は同じ主体・種別・URL・プロジェクトで行う。すでに開始した送信は取り消せない。送信先を許可リストから外しても、次回以降の送信は止まる。

## 検収・導入手順

1. デプロイ対象のインスタンスと D1 ID を照合する。差分と 0067 の適用予定を確認し、必要なら手元の Miniflare や隔離環境で確認する。本番にステージングの認可サーバー、KV、鍵、プロジェクトを結びつけない。
2. Hub の通常デプロイ経路で 0067 を反映する。最初はフラグ無し（既存 API のみ）か、`MCP_ENABLED=1` で許可無し（MCP への匿名 POST は401）にする。Reader 以外の本番設定を同時変更しない。
3. 既知の検証対象プロジェクト1件とその既存タスク1件だけに有効な短時間の Bearer を払い出す。開始・書き込み・購読権限を付けず、`initialize`、`notifications/initialized`、`tools/list`、対象タスクの `get_task_status`、別プロジェクト拒否を確認する。資格情報を外し、同じトークンが401に戻ることを確認する。
4. 本番で自動購読は作らない。通知を使うときは、管理者が選んだ受信先を登録し、無害な隔離プロジェクトの操作で HTTP 受付とクライアント側処理を分けて検証する。Runnerを更新する場合は空き時間に行い、停滞を別に検収する。
