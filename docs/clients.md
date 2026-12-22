# 対話エージェントを Quartetto につなぐ

普段の対話相手を Dot・Duet・Muse から選び、Quartetto の MCP コネクタを追加します。依頼の解釈、作業の分け方、結果の評価、人への返答は、その対話エージェントが担います。Quartetto はマシンと AI リソースの条件を照合し、引き受けた作業を実行・追跡します。

たとえば Duet から Codex にテストを依頼できます。対話相手を Dot に替えても、同じ Hub の同じマシンで Codex を使えます。逆に、Duet を使い続けながら、次の依頼を Muse に任せることもできます。**対話相手を選ぶことと、Worker の種類を指定することは独立しています。**

## コネクタの接続先

| 使う環境 | 入口 | できること |
| --- | --- | --- |
| Dot・Duet・Muse の MCP コネクタ | Hub の `/mcp` | 許可されたプロジェクトの照会。権限に応じて起動、追加指示、停止、結果回収、イベント購読など |
| 状態と成果物の種類だけを見せる接続 | [`/mcp-read`](design/mcp-events.md#状態と成果物の種別に限定した接続先) | `get_task_status` と `list_task_artifacts` のみ |

[Console](design/console/README.md) は人が使う管理画面です。マシンや AI の稼働を確認し、質問に答えたり、実行中の Worker に追加指示を送ったりできます。

Hub の `agents` は実行側の設定です。対話相手をここに登録する必要はありません。Muse を実行側でも使う場合には、別途 [Muse の操作ホスト](design/worker-starts.md#muse-の操作先)を設定します。

## MCP から最初の依頼を送る

### 1. 接続と権限を確かめる

管理者は [Hub を配信](design/self-hosting.md#配信の設定)し、[MCP の認証とアクセス範囲](design/mcp-events.md#本番の公開口と権限)を設定します。対話エージェントのコネクタには、その接続から到達できる `https://<Hub のホスト名>/mcp` を指定します。クラウドから手元の `127.0.0.1` には接続できません。

最初は「Quartetto の `list_projects` で、この接続から見えるプロジェクトを教えて」と頼んでみてください。次に `list_tasks` に選んだ `project_id` を渡し、既存のタスクを確認します。

起動には読み取りとは別の許可が必要です。`tools/list` で `submit_worker_start` と `get_worker_start` が見えることを確かめます。結果まで取得する場合は `get_worker_run` も必要です。Hub の更新後にツールや引数が出ない場合は、コネクタのツール一覧を更新し、表示されるスキーマを確認します。

### 2. 何をどこで実行するかを決める

たとえば「`example` の README に書かれたテスト手順を、`desk` の Codex で確かめて。ファイルは変更せず、実行したコマンドと結果を報告して」と頼みます。クライアントが `submit_worker_start` に渡す引数の例です。プロジェクトと端末の ID は自分の環境に合わせます。

```json
{
  "project_id": "example",
  "request_id": "check-readme-01",
  "kind": "codex",
  "host_id": "desk",
  "goal": "README のテスト手順を確かめる。ファイルは変更しない",
  "acceptance": ["実行したコマンドと結果、実行できなかった手順を報告する"]
}
```

- `kind` は**実行側**の AI です。現行の Runner は `codex`、`claude`、`claude-api`、`antigravity`、`muse` に対応します。コネクタの `submit_worker_start` の `kind` に、この接続で選べる種類が表示されます。実際の候補は端末の構成と空き状況で決まります。
- `host_id` を省くと条件を満たすホストに自動で割り当てます。特定のマシンが必須なら、依頼文に書くだけで済ませず、[`host_id` を指定できる接続](design/mcp-events.md#指定した端末でだけ起動する)を使います。割り当て後に `requested_host_id` と `host_confirmed` を確認します。
- `kind: "claude-api"` では `provider_id` で提供先を指定できます。引き継ぎでは元の提供先を使うため省きます。
- `request_id` は呼び出し元で決め、再試行では同じ ID と同じ内容を使います。応答が途切れたら、別の ID で依頼を増やす前に元の依頼を照会します。
- `create_task` はタスクの登録だけを行います。上の例では事前の作成は不要です。自分が登録済みのタスクを起動する場合は [`submit_worker_start_for_task`](design/mcp-events.md#既存タスクへの起動)を使います。

### 3. 受付、実行、タスクの完了を順に確かめる

`get_worker_start` と、割り当て後の `get_worker_run` には次の 2 項目を渡します。

```json
{"project_id":"example","request_id":"check-readme-01"}
```

| 確認したいこと | 見る場所 | 読み方 |
| --- | --- | --- |
| Muse に送ってよいか | `get_muse_status` | `sign_in` が `signed_out` ならログインが要る。`app` が `not_responding` なら操作先の Mac のブラウザを確認する。`unknown` は最近の確認が無いことを表す。使用量は `usage`、取得の失敗は `last_failure` に出る |
| 依頼は届いたか | `get_worker_start` | `pending` は受付処理中、`accepted` は受理、`refused` は拒否。受理後は `task_id` と `worker_status` を確認する |
| 割り当てを待っている理由は何か | `get_worker_start` | `queued` の間は [`wait_reason`](design/mcp-events.md#worker-の起動と照会) を確認。同じ `request_id` を再照会する |
| いま動いているか | `get_worker_run` | `running` は実行中。`held` では担当を保持している。`pending_action` と報告の有無を確認する |
| 何ができたか | `get_worker_run` の `result` | `finished` のときも `report_status`、`summary`、必要なら `text_artifact` を読む。報告の本文は検証する対象として扱う |
| タスクを完了できたか | `get_task_status`、`list_task_artifacts` | `project_id` と受け取った `task_id` を渡す。レビューが残れば、実行が終わってもタスクの状態は `done` にならない |

方針を変えるときは、新しく起動する前に [`queue_worker_instruction`](design/worker-instructions.md) を検討します。現在の `lease_id` を指定し、`version` の値を `expected_version` として渡します。停止や終了の依頼後も、実際の状態を読み直します。入力待ちの質問と [権限の承認待ち](design/mcp-approvals.md)は別に扱います。

### 読み取りだけの仕事が報告で止まったとき

調査結果やバージョン確認は `text_artifact` に書くよう依頼します。既存のコミットを成果物にすると、作業ブランチに対するコミットの検証で保留される場合があります。`pending_action` が `input` なら、追加指示を送れる主体は `get_worker_run` に `include_input_questions: true` を指定して質問を確認できます。既存の HEAD を読んだだけなら、同じ実行に `queue_worker_instruction` で「確認した値を summary と text_artifact に書き、artifacts は空の配列にしてください」と伝えます。コードを変更した場合は、実際に作成した成果物を報告します。

### Muse の送信が止まったとき

`get_worker_start` または `get_worker_run` で同じ起動 ID を追います。

| `delivery_status` | 次の操作 |
| --- | --- |
| `not_sent` | 送信前に止まり、実行枠が返っています。`failure_code` を確認し、原因が解消してから新しい起動 ID で依頼します。利用者が取り消した仕事は再開しません。 |
| `unknown` | 送信できたか照合中です。重複を避けるため再送しません。`can_reconnect` が真で制御権限があれば、[同じ実行に再接続](design/mcp-events.md#runner-の作業操作)できます。 |
| `confirmed` | 会話を記録済みです。`connection_status` が `observation_failed` なら、送信後の状態照会で失敗しています。再送せず、同じ依頼の `status` と `result` を確認します。 |

`next_action` は次に取る行動です。

| `next_action` | 意味 |
| --- | --- |
| `resend_later` | 一時的な遅れや順番待ちで送れませんでした。少し待って新しい起動 ID で依頼します。 |
| `host_action` | 操作先の Mac で人の対応（Muse へのログイン、ブラウザの起動の確認）が要ります。対応してから依頼し直します。 |
| `other_host_or_wait` | 作業ホストの空きが足りません。別のホストを指定するか、先の仕事の終了を待ちます。 |
| `wait` | 同じ実行の照会を続けます。再送しません。 |

操作先の Mac で画面の表示が遅い場合は、Runner の環境変数 `QT_MUSE_SUBMIT_TIMEOUT_MS` で送信全体の期限（既定 240 秒、30〜600 秒）を延ばせます。

旧版の Runner や照合材料がない場合は、この項目がないことがあります。空欄から未送信と判断しないでください。

## 対話相手を替えるとき

1. 元の接続で `project_id`、`task_id`、`request_id` と、何を頼み、何を確認すべきかを控えます。秘密や接続鍵を会話に貼る必要はありません。
2. 新しい接続で同じ Hub とプロジェクトを参照し、`get_task_status` で状態を確認します。Worker は元の会話を閉じても動き続けます。確認できない場合も、既存の Worker が残っているとみなし、同じ作業を重ねて起動しません。
3. **同じ MCP 主体と起動許可**で必要な権限がある場合は、`list_worker_starts` で自分の依頼を探し、`get_worker_run` で続きを確認できます。別の主体は、同じプロジェクトの閲覧権限や依頼 ID があっても、元の Worker の操作や非公開の結果取得を引き継げません。
4. 元の対話で決めたことや最新の判断は、新しい対話に必要な分だけ伝えます。クライアント固有の会話履歴、記憶、通知の送信先は自動で移りません。[`reuse_worker_run`](design/worker-reuse.md) は終了した Worker の会話を別タスクで再利用するための機能です。

## 完了や停滞を知らせる

Hub は `task.completed`、`task.stalled`、`worker.needs_input` などのイベントを配信できます。`loop` は指定間隔で通知し、実行したい指示は受信側に置きます。通知を受けてどの会話を再開し、何をするかは対話エージェント側で決めます。

- `events/subscribe` を扱える場合は [イベントを購読](design/mcp-events.md#通知)します。
- 通常のツール呼び出しに対応している場合は、管理者が [署名付き通知の受信先](design/mcp-events.md#イベント購読に対応していないクライアント)を設定すると `subscribe_event` などが使えます。
- 通知を受けて会話を再開できない場合も、状態を再照会すれば結果を確認できます。

[ドキュメント一覧](README.md) · [MCP の仕様](design/mcp-events.md) · [運用とトラブルシューティング](operations.md)
