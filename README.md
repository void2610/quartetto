# Quartetto

Quartetto では、ユーザーは普段 Conductor とだけ話す。Conductor は依頼を整理し、作業を Worker に割り振って結果を伝える。通常の Conductor は Claude Code の Mod で動く。作業中に条件が変わったら、Conductor が `qt_exec_send` で同じ Worker に伝える。

## 依頼から完了まで

- **Hub** はタスク、担当、進捗、追加指示、成果物を D1 に保存する。[割り当て](docs/design/agents-hosts.md)では、プロジェクトの要件、ホストの空き、使用上限と優先順位を確認する。作業を引き受けるときに発行する `lease` が担当とタスクを結び付ける。
- **Conductor** は依頼の内容や優先順位を決め、作業の開始、進捗確認、追加指示、完了の確認を行う。[Worker の起動と終了](docs/design/worker-lifecycle.md)には共通の手順を使う。
- **Runner** は Mac で動く実行プロセス。Dot や Codex が `qt-request` で Hub に登録した起動依頼を受け取り、Worker の起動から結果の記録までを担当する。登録後は依頼元のセッションを終了できる。通常のタスクは自動実行しない。設定とコマンド例は [Mac での起動と復旧](docs/design/worker-starts.md)を参照。
- **Worker** は実際の作業を担当する。Claude、Muse、Codex、agy、Claude API 互換の提供先を共通の操作で扱う。[追加指示](docs/design/worker-instructions.md)は実行中の会話に送る。途中入力できない実行では、ターンの終了後に同じ会話で再開する。

## Console

- Conductor との会話、プロジェクト別のタスク、成果物、[記憶の整理](docs/design/memory-review.md)、確認事項を表示する。タスク詳細には担当の状況と作業の経過が表示される。担当に直接追加指示を送りたいときはタスクの「…」を開く。
- 「リソース」では、エージェントの優先順位、API 提供先、利用状況、ホストと接続用の鍵を確認できる。端末の追加、鍵の発行と失効、接続の診断は [接続先と鍵](docs/design/connections.md)を参照。
- Console は Cloudflare Access の JWT を検証し、サービスバインディング経由で Hub の `ConsoleApi` を呼ぶ。管理用の `HUB_TOKEN` は持たない。`ACCESS_TEAM_DOMAIN` と `ACCESS_AUD` は Worker の環境変数に設定する。
- Conductor は `GET /v1/console/messages/wait` で伝言を待ち受け、`POST /v1/console/messages/:id/pick` で受け取る。返答、セッションの再開、通知の扱いは [Conductor の起動条件](docs/design/conductor-wake.md)を参照。

## Conductor との通信

Cloudflare の Durable Object `ConsoleInbox` が到着を通知する。Mod は `session.start` から待ち受け、未読の確認には `GET /v1/console/messages?pending=1` を使う。メッセージを受け取れるのは一度だけで、`[qt-wake]` を通じてユーザーの発言が Conductor に届く。

Mod は `turn.complete` で `POST /v1/console/replies` に返答を記録し、元の伝言があれば `in_reply_to` で関連付ける。アプリや端末からの発言は `source` が `chat` のメッセージとして記録する。`PUT /v1/console/conductor` で稼働状況を更新する。

## 構成

| 場所 | 役割 |
| --- | --- |
| `packages/core` | Hub、Console、Mod、Runner が共有する型、検証、Worker の定義。`src/pure/` は外部依存を持たない |
| `apps/hub` | Cloudflare Worker `quartetto-hub` と D1。スキーマの変更は `migrations/` に追加する |
| `apps/console` | Cloudflare Worker `quartetto-console` と [Web 画面](docs/design/console/README.md) |
| `mods/conductor`、`mods/worker` | Claude Code の Mod。`mods/conductor/runner` は Claude Code のセッションを使わずに実行できる |
| `plugins/` | `pnpm build:mods` で生成する配布用ファイル |
| `tools/` | `qt-connection`、`qt-relay`、`qt-muse`、`qt-gui-run` などの CLI |

## 手順

```sh
pnpm install --frozen-lockfile
pnpm build:mods
pnpm verify
```

Node.js 24 と pnpm を使う。`pnpm verify` は型検査、静的解析、テスト、生成物の照合、非公開語の検査を行う。非公開語の検査には `QT_PRIVATE_WORDS` または `~/.config/quartetto/private-words` が必要。デプロイと Cloudflare の設定は Conductor が担当する。[運用手順](docs/operations.md)にマイグレーションと公開後の動作確認をまとめている。

## ライセンス

[MIT License](LICENSE) © 2026 sample-team
