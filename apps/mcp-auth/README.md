# Quartetto MCP 用の独立した認可サーバー（ステージング専用）

既存の Cloudflare Workers / KV 上で [Workers OAuth Provider v1](https://developers.cloudflare.com/agents/model-context-protocol/guides/securing-mcp-server/) を動かし、既存の GitHub アカウントで本人確認する。GitHub は上流の本人確認だけを担当し、ChatGPT の OAuth クライアント登録・同意・コード交換・PKCE 検証・リソース限定の不透明トークンはライブラリが担当する。GitHub 側のトークンやユーザー名は保存しない。GitHub の公開識別子を読むだけで、リポジトリ、組織、メールの権限を要求しない。既に広い権限の付いたトークンは拒否する。

Hub は受け取ったトークンをそのまま Cloudflare の非公開サービスバインディング `QuartettoOAuth` で検証する。外部からの主体・スコープを示すヘッダーは使わない。有効なリソース、期限、本人の数字ID、`quartetto:read` と `quartetto:project:oauth-sandbox` が揃わなければ通さない。この方式から Worker を起動することはできない。JWT 対応の管理型認可サーバーを使う既存方式は変更しない。

## ステージングの準備

1. 本番とは別の Worker 名・KV・D1 を用意する。両方の `wrangler.*.example.jsonc` を別のファイルへコピーし、ステージングの識別子だけを入れる。Hub 側には本番のリポジトリ連携、Runner、起動クライアントの許可、GitHub webhook をつなげない。
2. GitHub でステージング専用 OAuth App を登録し、Authorization callback URL を `<ISSUER>/github/callback` に固定する。GitHub Client ID / secret と本人の数字IDの配列 `GITHUB_OWNER_IDS`（最大5名）を認可 Worker の設定に登録する。秘密値はコミットや URL に入れない。数字IDはログイン後の GitHub API が確認した値と照合する。
3. ChatGPT の設定画面で案内された OAuth リダイレクト URL をそのまま `OPENAI_REDIRECT_URI` に指定する。DCR で受理する宛先はその1本だけ。CIMD は使わない。公開クライアントも S256 PKCE が必須。認可画面では同意した場合だけ GitHub へ進む。
4. Hub の独立 D1 にマイグレーションを適用し、空の `oauth-sandbox` だけを登録する。Hub の `MCP_EVENTS_ENCRYPTION_KEY` にステージング専用鍵、`MCP_EVENTS_OAUTH` に以下の形式を設定する。静的 Bearer と同時に設定しない。

   ```json
   {"mode":"bound_staging","issuer":"https://auth.example.invalid","resource":"https://hub.example.invalid/mcp","subjects":[{"sub":"123456","projects":["oauth-sandbox"]}]}
   ```

5. 既存プロジェクトの接続を一切作らず、ChatGPT の試験プラグインを認可する。起動機能が表示されないことを確認し、検証用タスクを通常の状態遷移で終了させる。Hub の受付、署名付きコールバックの 2xx、ChatGPT の起床は別に検証する。既存 Runner は使わない。作業後は購読と試験アプリの許可を外す。
6. 認可 Worker の許可から対象の数字IDを外すと、次回のトークン検証とコールバック配信から止まる。Hub の許可リストも外す。GitHub で上流の許可を取り消しただけでは、すでに発行したステージングの OAuth 権限は即時消滅しない。試験終了時はプラグインと認可 Worker の権限を取り消す。

まだアカウント側の設定・デプロイ・ChatGPT との実通信は行っていない。ローカルでは隔離 KV と GitHub のテスト輸送を使い、実際のライブラリで DCR・同意・GitHub 復帰・コード交換・オーディエンス照合を通す。

```sh
pnpm --filter @quartetto/mcp-auth test
pnpm --filter @quartetto/hub exec vitest run test/mcp-oauth.test.ts test/mcp-events.test.ts
```
