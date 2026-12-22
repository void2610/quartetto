# 脆弱性の報告

公開の Issue には書かず、GitHub の [非公開の報告](https://github.com/void2610/quartetto/security/advisories/new) から知らせてください。影響を受ける部分、再現の手順、想定される被害を添えてください。鍵やトークンの値は含めないでください。

修正は最新の `main` に入れます。古い版への修正の提供はありません。

## 前提としている権限

- Hub は一人の利用者のための構成です。同じ Hub の中で利用者を分ける仕組みはありません。
- Worker は、端末にログインしているユーザーの権限でファイルの変更とコマンドの実行ができます。Claude Code の `bypassPermissions` と、Muse の許可カードの自動承認を使います。信頼できるリポジトリと端末でだけ動かしてください。
- 用途ごとの鍵は [接続設定](docs/design/connections.md)、対話エージェントに渡す権限は [MCP](docs/design/mcp-events.md) で絞れます。
