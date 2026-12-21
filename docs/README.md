# Quartetto のドキュメント

Quartetto は、対話エージェントが複数のマシンと AI リソースを共通の手順で使うための基盤です。使い始めるときは [全体像とローカルでの試し方](../README.md)、すでに Hub がある場合は [対話エージェントの接続](clients.md) から進めます。

## 何をしたいですか

| 目的 | 手順と仕様 |
| --- | --- |
| Dot・Duet・Muse から仕事を頼む、対話相手を替える | [最初の依頼と引き継ぎ](clients.md) · [MCP の権限とツール](design/mcp-events.md) · [承認待ちの確認](design/mcp-approvals.md) |
| MCP から起動して結果を追う | [Worker の起動と照会](design/worker-starts.md) |
| 完了や停滞を知る、定期的に確認する | [イベント購読と loop](design/mcp-events.md#通知) |
| Hub を用意して端末をつなぐ | [セルフホスト](design/self-hosting.md) · [接続先と鍵](design/connections.md) · [端末の追加・更新](design/runner-install.md) · [Mac の準備](mac-preparation.md) |
| 実行できる AI、マシン、同時実行数を決める | [エージェントとホスト](design/agents-hosts.md) · [登録項目](design/registration.md) |
| 画面で作業やリソースを確認する | [Console](design/console/README.md) · [デザインシステム](design/console/design-system.md) |
| 配信・診断・保守をする | [運用手順](operations.md) · [公開前の確認](design/release.md) |

## 依頼から結果まで

1. **対話エージェント**が人と目的や完了条件を決めます。どの対話相手から依頼しても、Hub に残る作業の単位はプロジェクト内の [タスク](design/task-state.md) です。
2. **Hub** は [起動依頼](design/worker-starts.md) を記録します。`host` はマシン、`agent` は実行に使う AI の設定、`pool` は複数の設定で共有できる利用枠です。条件を満たす組み合わせをタスクに割り当てた記録が `lease` です。
3. **Runner** が端末で **Worker** を起動し、[作業環境の準備と後片付け](design/worker-lifecycle.md)を担います。実行中の [追加指示](design/worker-instructions.md) と、終了後の [会話の再利用](design/worker-reuse.md) は別の操作です。
4. **対話エージェントや人**が報告や [画像・録画](design/worker-recordings.md) を確認し、次の判断をします。コードの変更には [作業ブランチ](design/worker-branch.md)、[push 先](design/worker-push.md)、[PR の追跡](design/pr-tracking.md)、[CI の確認](design/ci-verify.md) も関係します。

端末の機能や接続を扱うのが **Relay**、AI の使用量を収集するのが **Monitor** です。Mac の GUI 操作は [qt-gui-run](../tools/qt-gui-run/README.md)、Muse を Worker として操作する場合は [qt-muse](../tools/qt-muse/README.md) と [機能一覧](../tools/qt-muse/FEATURES.md) を参照してください。

## 記憶と実行設定

[記憶の見直し](design/memory-review.md) と [Muse の設定](design/muse-persona.md) は実行時の情報を扱います。対話エージェントを替えるときの注意点は [引き継ぎ](clients.md#対話相手を替えるとき) を参照してください。

## ソースの構成

| 場所 | 役割 |
| --- | --- |
| [packages/core](../packages/core) | Hub、Console、Runner、Mod が共有する型、検証、Worker の定義。`src/pure/` は外部依存を持たない |
| [apps/hub](../apps/hub) | Cloudflare Worker、MCP、D1。スキーマの変更は `migrations/` に追加する |
| [apps/console](../apps/console) | Console の Web 画面と Cloudflare Worker |
| [apps/runner](../apps/runner) | [Runner](../apps/runner/runner)・[Monitor](../apps/runner/monitor)・[操作の検査](../apps/runner/guard) と Worker ごとの実装 |
| [mods/worker](../mods/worker) | Claude Code の Worker Mod |
| [plugins](../plugins) | `pnpm build:mods` が生成する配布用ファイル |
| [tools/instance](../tools/instance) | 初期設定、配信、常駐、診断を行う `./quartetto` の実装 |
| [tools](../tools) | 端末鍵の管理、Relay、ブラウザ操作などの CLI |
