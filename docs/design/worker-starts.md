# Claude Code に依存しない Worker 起動

普段の Conductor は Claude Code の Mod が担当する。依頼の整理や優先順位の判断は呼び出し元に残し、明示的に登録した作業の起動と監視を Hub とホストが引き受ける。通常のタスク作成や lease の取得だけでは自動実行しない。

Console はタスク見出しの「いま」に起動待ちの理由、起動中の担当、入力待ちや失敗を表示する。別の Worker が担当した後は、以前の起動失敗を表示しない。

## Conductor からの依頼

`qt_candidates` は `GET /v1/candidates?runner=true` で Runner が担当できる候補と操作を表示する。`qt_exec_start` と [`qt_exec_assign`](worker-reuse.md) はタスクを決め、`POST /v1/starts/dispatch` に `task_id`、割り当て条件、指示書の入力 `start` を渡す。Hub はプライマリの優先順、並列実行の指定、提供先、ホストの容量と排他を確認し、lease、起動依頼、取得イベントを一括で登録する。応答の `runner_status: queued` は予約を示す。起動や終了は `qt_exec_status` で確認する。依頼元の会話を閉じても Runner が処理を続ける。

`POST /v1/starts/:id/control` は対象 lease と版を照合する。`cancel` は予約中なら即時に返却し、実行中なら追加指示を締め切って停止を待つ。`interrupt` は対応する担当だけを一時停止し、停止を確認してから同じ会話に次の指示を渡す。`close` は終了条件を確認し、`set_branch` は依頼の原文を保って検収先を更新する。制御要求の `pending` が真なら完了を確認するまで lease を返さない。

## Hub の責務

- `POST /v1/starts` は `request_id` と入力を保存し、同じトランザクションでタスクを作る。同じ内容を再送すると既存の状態を返す。ID が同じで内容が違う場合は 409 を返す。Quartetto 自身の改善を除き、人間の発言を示す `human_message_id` が必要。管理者が許可した [外部クライアントの依頼](#外部クライアントから依頼する) は専用の受付箱から入る。
- `GET /v1/starts/:id` は起動状態、タスクの状態、待機・失敗の理由、Worker の参照、終了結果を返す。`finished` は報告を受け取った状態。タスクの完了は [タスクの状態遷移](task-state.md) に従い、成果物や検収が必要な場合がある。
- `GET /v1/runner/:host/poll` で自ホストが所有する実行とキューの先頭を調べる。起動権は `POST /v1/runner/:host/:id/claim` が返した `start` に限る。候補、要求能力、容量、プロジェクト排他は通常の lease と同じ判定を使う。Runner は同じ作業場所の二重使用を避けるため同一ホスト・同一プロジェクトを専有する。待機中は理由を保存し、別の依頼にも順番を回す。
- `kinds` はこのホストで起動できる種類を表す。`assigned=all` を付けた Runner は、設定が欠けていても自分が担当する依頼をすべて照合する。起動前なら失敗理由を保存して予約を返す。実行中は担当を保持し、設定が戻ったら同じ実行先の監視を続ける。担当が未定の依頼は起動できる Runner だけに渡す。
- 予約済みなら `queued` から `starting` への遷移だけを競合なく確定する。未予約の CLI 依頼では取得時に lease の発行と取得イベントもまとめて確定する。取得応答を再生すると二重起動につながるため、一般の HTTP 冪等キーのキャッシュからは除外する。
- `POST /v1/runner/:host/:id/report` はホスト・lease・版が一致したときだけ状態、参照、イベントを一緒に更新する。`running` と `held` では lease を保持し、`finished` と `failed` で返す。通常の Mod は所有者の異なる lease を操作しない。

## 実行中の監視と終了

Runner は `observeRun` で状態を読み、[追加指示](worker-instructions.md)を受け取れる時点で 1 件ずつ送る。実行中の入力に対応した会話は終了を待たない。終了を示す出力だけが先に届くことがあるため、Runner は起動したプロセスの終了まで再開と片付けを待つ。Conductor と Console は Hub の状態と結果を読む。

Runner が成果物の登録、終了条件の確認、指示の締め切りと後片付けを行う。Runner は終了記録を照合して結果を Hub に返し、Hub が結果と lease を一緒に確定する。
確定時、終了報告に記載された既知の公開ドキュメント形式で、元の依頼への単なる参照ではない明示的な `kind: doc` は、同じトランザクションでタスクと lease の成果物へ結ぶ。別タスクの URL は奪わない。コミット、PR、任意の外部 URL、ローカルファイルはこの経路で完了の根拠にせず、従来どおり専用の登録・レビュー経路を使う。過去の報告には遡及しない。

公開しない短いテキストが成果物の場合は、JSON の `qt-report` に `"text_artifact": "本文"` を明示する。1件、UTF-8 で最大4 KiB。Hub は同じタスクと担当の終了報告に一致する場合に本文を既存の成果物表へ保存し、アクセスできるURLを作らない。MCP でその実行を所有する主体だけが、通常どおり `get_worker_run` を呼んで `result.text_artifact` を取得できる。本文は信頼しないデータとして扱う。通常の成果物一覧は本文を返さず、レビュー・デプロイ・受け入れの条件は別に確認する。

## Dot や Codex から依頼する

Hub の D1 には `0059_runner_dispatch.sql` 以降、配信する版の最新まで適用する。Hub の `START_RUNNER_HOST` には Runner が動く登録済みホスト ID をカンマで区切って指定する。作業ホストのないブラウザ操作は先頭の Runner が扱う。依頼元には `request`、実行する Mac には `runner` の[端末鍵](connections.md)を発行する。共通の依頼用シークレット `START_REQUEST_TOKEN` も使える。Runner の指定がない Hub は新規の起動依頼を受け付けない。

呼び出し元には [共通設定](connections.md) で `hub_url` と `token_files.request` を設定する。環境変数 `QT_HUB_URL` と `QT_REQUEST_TOKEN_FILE` も使える。鍵が使える範囲は依頼の登録と ID を指定した照会に限る。プロジェクトの設定変更やホストの操作には使えない。照会と同じ ID の再送は、その依頼を登録した鍵に限る。別の依頼用の鍵からは見つからないものとして扱い、同じ ID の再送は 409 にする。従来の共通トークン（`START_REQUEST_TOKEN`）は 1 つの依頼元として扱い、登録元を控える前の依頼もこのトークンから照会できる。

リポジトリのルートで Node.js 24 と pnpm を使う。同じ依頼の再送には同じ ID と同じ本文を使う。登録が返った時点で CLI と依頼元のセッションを終了できる。

```sh
pnpm -s qt:request submit <<'JSON'
{"request_id":"readme-review-01","project_id":"quartetto","goal":"README の起動手順を確認する。ファイルは変更しない","acceptance":["不足している手順を報告する"]}
JSON
pnpm -s qt:request status readme-review-01
```

### 外部クライアントから依頼する

外部クライアントには Hub の共通鍵や D1・Cloudflare の管理権限を渡さない。管理者はクライアントごとに新しい 32 バイトの鍵を生成し、パディングなしの Base64url（43 文字）に変換して、クライアントのシークレット管理先に登録する。Hub には平文を渡さず、43 文字の鍵の SHA-256（小文字 16 進数）のみを許可設定に入れる。Quartetto は外部サービス側の鍵を自動設定しない。

Hub の `EXTERNAL_START_CLIENTS` は次の項目を備えた JSON 配列。 `./quartetto wrangler hub secret put EXTERNAL_START_CLIENTS` の入力欄から登録する。鍵の平文はコマンドの引数・ログ・依頼本文・バージョン管理に残さない。

| 項目 | 役割 |
|---|---|
| `id` | 一意で固定のクライアント ID |
| `token_sha256` | クライアント専用鍵の SHA-256。一意の 64 文字 |
| `projects` | 許可する明示的なプロジェクト ID の配列 |
| `kinds` | 許可する Worker の種類の配列 |
| `expires_at` | 許可の終了時刻（UTC の ISO 8601） |

一次的に 1 組のプロジェクトと Worker だけを許可する場合は、別のシークレット
`EXTERNAL_START_CLIENTS_EPHEMERAL` に配列でなく 1 件のオブジェクトを置く。
上の項目に `issued_at` (UTC の ISO 8601) を足し、有効期間は開始から最大 30 分。
既存許可と ID または鍵のダイジェストが重複するもの、期間外、書式の誤りは無視する。
元の許可の値を書き換える必要はなく、受付と起動前の照合はどちらにも同じように行う。

クライアントは専用鍵を `Authorization: Bearer <鍵>` に付けて `POST /v1/external/starts` に送る。本文の JSON は通常の `POST /v1/starts` と同じだが、`request_id` はクライアント内で一意にし、`human_message_id` は書かない。許可された依頼だけを Hub が内部の D1 受付箱に登録する（202）。同じクライアント・ID・本文の再送は同じ依頼を返し、本文が異なれば 409 を返す。

Hub は Runner の取得時と定期処理で受付を処理し、その時点でも許可されているものだけを起動依頼に移す。起動依頼には `origin: "external"`、イベント `start.external` にはクライアント ID を残す。クライアント自身の有効な鍵で `GET /v1/external/starts/:request_id` を使うと、そのクライアントに所属し、現在の許可にも合う依頼の受付状態・Worker の状態だけを取得できる。一覧取得、一般の起動・制御 API、許可設定へのアクセスはできない。

鍵を更新するときは同じクライアント ID でダイジェストを置き換える。取り下げるときはその登録を削除する。既に起動依頼へ移した分は登録の削除だけでは止まらない。必要な分は `qt_exec_cancel` か Console から止める。

旧受付 API は廃止済み。旧設定を読み替えず、管理者が新しいクライアント登録を行う。0066 は旧受付で保留中の行を終了し、既に受理・拒否済みの行と実行履歴は維持する。

### Worker の指定

Conductor との共有契約を明示的に使う場合、CLI の `claude_reason` または `/starts/dispatch` の `start.claude_reason` にその理由を書く。会話の再利用時も必要。共有契約を使わない Claude 互換 API には不要。起動前に使用量が制限に達した場合、予約済みの依頼は `usage_restricted` で終了し、容量を返す。予約前の CLI 依頼は容量を使わずに再確認を待つ。詳しくは[ツール実行判定](conductor-guards.md)を参照。

`kind` は `codex`（省略時）、`antigravity`（agy）、`claude`（契約）、`muse`、`claude-api` から選ぶ。`claude-api` に限り `provider_id` で登録済みの提供先を指定できる。省略時は空き、ホストにある鍵と設定した優先順で選ぶ。鍵や接続先の URL は依頼に含めない。接続した Runner が申告する `kinds` と Worker のプロファイルの両方に合う依頼だけが対象になる。種類の申告がない Runner には Codex だけを割り当てる。

`claude` は実行ホストで Claude Code にログインした契約を使う。Runner は開始と再開の前に認証方式を確認し、API の鍵や別の接続先へ切り替えない。契約の利用量は通常の Claude と同じ枠で扱う。Mod が直接管理する Claude のローカル・クラウドセッションは従来の操作方法を使う。

### Muse の操作先

`QT_MUSE_CONTROL_HOST` にエージェントの `control_host` と同じホスト ID を指定した Runner で扱う。操作先が別の Mac なら `QT_MUSE_SSH_HOST` に SSH 設定のホスト名を指定する。ログイン情報は操作する Mac だけで管理する。接続先と実行するコマンドは Runner 側で固定し、指示書は標準入力に渡す。設定がない Runner は Muse の作業を取得しない。`./quartetto start runner` で登録する場合も、この二つの環境変数から操作先を設定できる。予約後に設定不足が分かった場合は、設定を直して Runner を起動するか、`qt_exec_cancel` で予約を取り消す。

Runner は送信前に所有者と操作ホストを記録する。操作ホストは [qt-muse](../../tools/qt-muse/README.md) の記録で担当と URL を照合する。Hub への起動報告が途切れた場合は `lookup` で同じスレッドを取得する。操作に失敗したときは保留し、作業の取り消し時は停止を確かめてからスレッドを閉じる。権限の確認中は追加指示を保留する。Conductor は `qt_exec_status` で確認内容を読み、`qt_exec_send` にその `permission_id` と `approve: true` または `deny: true` を渡す。確認内容や担当が変わっていれば操作しない。Runner 自身には許可を決める操作を渡さない。

SSH の終了コードが 0 でも、`qt-muse` が `error` を返した操作は失敗として扱う。状態照会でブラウザが使用中のときは次回に再確認する。一時停止とキャンセルでは `ok: true` を受け取るまで送信済みと記録せず、受け付けた後も画面で停止を確認するまで作業場所を確保する。

## Mac での実行と復旧

Runner は子プロセスに接続設定の絶対パスを渡す。
Claude 互換 API の鍵は、その設定に対応する `providers` から起動時に読む。
管理鍵や Runner の鍵を指す環境変数、Cloudflare の API トークンは渡さない。

Mac の Runner は [共通設定](connections.md) の `hub_url`、`host`（Hub の `START_RUNNER_HOST` のいずれか）、`token_files.runner` を使う。環境変数 `QT_HUB_URL`、`QT_RELAY_HOST`、`QT_RUNNER_TOKEN_FILE` でも指定できる。対象の CLI が認証済みで、プロジェクトの作業場所にアクセスできるユーザーでリポジトリのルートから `pnpm -s qt:runner` を起動する。15 秒間隔で照会する。`--once` を付けると照会を 1 回で終える。監視や結果回収にも Runner が必要なので、通常は常駐させる。

macOS ではログインユーザーの LaunchAgent で `qt-runner` を実行する。`RunAtLoad` と `KeepAlive` でログイン時と異常終了時に起動し、`AbandonProcessGroup` で Runner の再起動時も Worker を生かす。`SIGTERM` または `SIGINT` を受けると、新しい依頼の引き受けを止め、処理中の依頼の記録を終えてから終了する。ログには初回接続と再接続の成功を出す。確認には `qt-connection check runner` を使い、常駐中に別の Runner を起動しない。

- CLI は自ホストで実行する。準備、指示書、CLI の起動、結果の検証、後片付けには [Worker のライフサイクル](worker-lifecycle.md) と同じ処理を使う。Claude Code の登録処理や会話のターンは使わない。
- 起動直前に `~/.local/share/quartetto/<kind>/<lease ID>/owner.json` に依頼、タスク、lease、種類、提供先、起動先を保存する。Mac の GUI セッションでは起動を仲介したコマンドと Worker の PID が異なるため、実行中のシェルが記録した PID を照合する。仲介プロセスが PID を書いてから30秒間は、Worker の PID の書き込みを待ち、他の依頼を処理する。書き込みがなければ照合が必要な状態にし、代わりの Worker を立ち上げない。既存の実行は指示書と PID のコマンドを照合して監視する。タスクの取り消し時には所有を確認したプロセスの子に停止を求め、終了記録を待つ。
- 起動失敗と終了結果は後片付けを済ませて `~/.local/state/quartetto/runner/` の SQLite に記録し、Hub への送信が済んだものを消す。Hub とホスト ID ごとに見回りを排他し、前回と同じ依頼・タスク・lease の未送信結果だけを再送する。結果送信中に Runner が停止しても、起動や後片付けを繰り返さない。
- 終了を確認できれば報告や失敗理由を記録し、閉じる条件を満たせば片付けて lease を返す。終了結果を確認できない場合は `held` にして再照合を続ける。時間経過を停止の証拠にはしない。起動記録そのものが失われた場合は人による確認が必要。ただし `starting` または `held` の依頼で、Hub にも起動の報告（作業フォルダや会話の担当）が無く `owner.json` も無ければ、Worker を起こす前に Runner が止まったと分かる。同じ台の Runner は一度に 1 つしか回らないので、後片付けを行ってから `failed`（`launch_not_recorded`、取り消し済みなら `cancelled` か `task_cancelled`）を報告して lease を返す。
- `apps/hub/test/starts.test.ts` は隔離した Hub とテスト用 CLI で二重登録、競合、起動直後の強制終了、PID の不一致、引き継ぎ、実行ファイルがない場合の回収を確かめる。
- `apps/hub/test/mcp-runner-e2e.test.ts` は Conductor を起動せず、MCP から依頼を二重に送り、隔離した Hub と実 Runner プロセスでテスト用 Codex CLI を一度だけ起動する。起動報告前の Runner 強制終了と復旧、成果物の照会、署名付き完了通知が一度だけ届くことまで検証する。本番の AI アカウントや webhook には接続しない。

## 実行中の進捗と追加指示

Runner は所有を確認したプロセスから直近の進捗を読み、変化があるときに Hub に送る。依頼の照会でも `activity_text` と `last_activity_at` を取得できる。`held` のときは同じ lease を保持する。Console では Worker の返答待ち（`needs_input`）、利用上限（`usage_limited`）、所有権や終了条件の確認が必要な保留（`held`）を区別する。実行環境の診断文は起動依頼の照会で確認し、イベントには状態と報告の種別だけを残す。

[追加指示](worker-instructions.md)は Conductor が `qt_exec_send` で登録する。Console のタスク詳細からも登録できる。依頼専用 CLI の権限は起動依頼の登録と照会に限る。Runner は実行中の入力が開いていれば同じプロセスに指示を送り、閉じていればターンの終了を確認してから同じ会話で再開する。指示を受け取った場合は前の報告を完了として扱わない。終了処理に入る前に指示の受付を閉じる。受付に失敗した場合は後片付けを始めず、次の照会で確認する。

## 起動先の照合

`AGENT_CATALOG` の `runner` が実行するアダプターを決める。プロセス型は作業ごとの `run_dir` を持つ。ブラウザ型は `profile.thread` に URL のフィールド、操作ホストのフィールド、URL の検証関数を持つ。Hub の起動報告、Runner の復旧、承認の宛先確認には `worker-target.ts` の同じ照合を使う。操作ホストか会話のどちらかが変わっていれば承認を引き継がない。Console も検証を通った URL だけをリンクにする。

ブラウザ型の担当は `adapters/registry.ts` で `ThreadControl` を提供する。接続可能な操作ホスト、起動報告を失ったときに同じ会話を特定する処理、停止を確認する条件をここから取得する。操作先に接続できない Runner はその担当の依頼を取得しない。終了確認まで作業場所を確保し続ける。
