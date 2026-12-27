# Worker の起動と照会

何を依頼するか、どの結果を採用するかは人と対話エージェントが決める。Hub の役割は依頼の記録、実行条件の確認、マシンと AI の割り当て。Runner は端末で Worker を起動し、監視と結果の返却を行う。タスクの登録だけでは実行は始まらない。

Dot・Duet・Muse から [MCP コネクタ](../clients.md) を通して依頼する。新しいタスクと一緒に実行するなら `submit_worker_start`、自分の既存タスクなら `submit_worker_start_for_task`、以前の会話を別のタスクで使うなら [`reuse_worker_run`](worker-reuse.md) を選ぶ。

## 実行の準備

Hub の D1 には配信する版のマイグレーションを最新まで適用する。実行端末では [Runner を登録し、実行を許可する](runner-install.md)。`START_RUNNER_HOST` は初期ホストと旧版の Runner に使う。管理対象の端末では Hub 上の有効状態と鍵の失効状態を確認する。

Console はタスク見出しの「いま」に起動待ちの理由、起動中の担当、入力待ちや失敗を表示する。別の Worker が担当した後は、以前の起動失敗を表示しない。

## MCP から依頼する

[接続から結果確認までの例](../clients.md) を参照。起動には `kind` を明示する。対象の端末を固定するときは [`host_id` を指定](mcp-events.md#指定した端末でだけ起動する) する。外部の対話エージェントに Runner や Hub 管理用の鍵を渡す必要はない。

## 起動許可

Hub の `MCP_ENABLED` と [認証・アクセス範囲](mcp-events.md#本番の公開口と権限) を設定する。通常の接続では MCP 主体の `start_client_id` に対応する許可を Hub の `EXTERNAL_START_CLIENTS` に登録する。例は `example` プロジェクトで Codex と Muse だけを使う設定。ID と有効期限は運用に合わせる。

```json
[{"id":"my-starts","projects":["example"],"kinds":["codex","muse"],"expires_at":"2030-01-01T00:00:00.000Z"}]
```

これは認証後に照合する許可の一覧で、ここに認証用トークンを指定する必要はない。接続側でも同じプロジェクトを許可し、`start_client_id` に `my-starts` を指定する。外部 OAuth の場合は `quartetto:start` も要求する。Access の [オペレーター構成](mcp-events.md#同じ-oauth-接続で作業を操作する) を選んだ場合はその設定を使う。個別の結果照会、追加指示、制御には [実行操作の権限](mcp-events.md#runner-の作業操作) が必要。

## Worker の指定

`kind` は `codex`、`antigravity`（agy）、`claude`（契約）、`muse`、`claude-api` から選ぶ。`claude-api` に限り `provider_id` で登録済みの提供先を指定できる。省略時は空き、ホストにある鍵と設定した優先順で選ぶ。鍵や接続先の URL は依頼に含めない。接続した Runner が申告する `kinds` と Worker のプロファイルの両方に合う依頼だけが対象になる。種類の申告がない Runner には Codex だけを割り当てる。

`claude` は実行ホストで Claude Code にログインした契約を使う。Runner は開始と再開の前に認証方式を確認し、API の鍵や別の接続先へ切り替えない。契約の利用量は通常の Claude と同じ枠で扱う。

### Muse の操作先

`QT_MUSE_CONTROL_HOST` にエージェントの `control_host` と同じホスト ID を指定した Runner で扱う。操作先が別の Mac なら `QT_MUSE_SSH_HOST` に SSH 設定のホスト名を指定する。ログイン情報は操作する Mac だけで管理する。接続先と実行するコマンドは Runner 側で固定し、指示書は標準入力に渡す。設定がない Runner は Muse の作業を取得しない。`./quartetto start runner` で登録する場合も、この二つの環境変数から操作先を設定できる。予約後に設定不足が分かった場合は、設定を直して Runner を起動するか、依頼元で利用できる停止操作を使う。

Runner は送信前に所有者と操作ホストを記録する。操作ホストは [qt-muse](../../tools/qt-muse/README.md) の記録で担当と URL を照合する。Hub への起動報告が途切れた場合は `lookup` で同じスレッドを取得する。操作に失敗したときは保留し、作業の取り消し時は停止を確かめてからスレッドを閉じる。

Muse のブラウザは `control_host` で動く。作業ホストも割り当てた場合、Unity などの起動前にその Mac の作業フォルダと空きメモリを調べる。作業ホストを指定しない実行ではブラウザの台を作業ホストとみなさない。準備時に Unity が起動済みなら、Muse の後片付けで既存の Editor を止めない。

担当のタスク ID と lease ID を伴う通常の監視では、`qt-muse` が [許可カードを自動承認](../../tools/qt-muse/README.md#worker-の許可) する。恒久的な許可だけが選べる場合はタスク終了後も許可が残り得る。カードが変わるなどして承認できない場合は保留する。閲覧だけの照会や停止後の再確認では押さない。[MCP での承認待ちの観測](mcp-approvals.md) と会話への回答はそれぞれ別の操作になる。

SSH の終了コードが 0 でも、`qt-muse` が `error` を返した操作は失敗として扱う。状態照会でブラウザが使用中のときは次回に再確認する。一時停止とキャンセルでは `ok: true` を受け取るまで送信済みと記録せず、受け付けた後も画面で停止を確認するまで作業場所を確保する。

## Hub の責務

- `project_id` と `request_id` で受付状況を照会する。同じ依頼を再送すると既存の状態を返し、同じ ID で入力を書き換えることは拒否する。起動許可を共有していても、別の主体が登録した実行は操作できない。
- `get_worker_start` で受付結果と起動状態を、`get_worker_run` で担当と実行結果を調べる。`finished` は報告が届いた状態。[タスクの完了](task-state.md)には成果物や検収が必要な場合がある。
- `GET /v1/runner/:host/poll` で自ホストが所有する実行とキューの先頭を調べる。起動権は `POST /v1/runner/:host/:id/claim` が返した `start` に限る。候補、要求能力、容量、プロジェクト排他は通常の lease と同じ判定を使う。Runner は同じ作業場所の二重使用を避けるため同一ホスト・同一プロジェクトを専有する。待機中は理由を保存し、別の依頼にも順番を回す。
- `kinds` はこのホストで起動できる種類を表す。`assigned=all` を付けた Runner は、設定が欠けていても自分が担当する依頼をすべて照合する。起動前なら失敗理由を保存して予約を返す。実行中は担当を保持し、設定が戻ったら同じ実行先の監視を続ける。担当が未定の依頼は起動できる Runner だけに渡す。
- 予約済みなら `queued` から `starting` への遷移だけを競合なく確定する。未予約の依頼では取得時に lease の発行と取得イベントもまとめて確定する。取得応答を再生すると二重起動につながるため、一般の HTTP 冪等キーのキャッシュからは除外する。
- `POST /v1/runner/:host/:id/report` はホスト・lease・版が一致したときだけ状態、参照、イベントを一緒に更新する。`running` と `held` では lease を保持し、`finished` と `failed` で返す。

`control_worker_run` は対象 lease と版を照合する。`cancel` は予約中なら即時に返却し、実行中なら追加指示を締め切って停止を待つ。`interrupt` は対応する担当だけを一時停止し、停止を確認してから同じ会話に次の指示を渡す。`close` は作業中なら終わるのを待ち、入力待ちや利用上限で止まっている担当は会話の担当でもその場で閉じる。閉じる前に終了条件を確認し、満たさなければ理由を付けて保留にする。`cancel` と `close` を受けた作業は、未完了の追加指示があっても停止を先に進める。`set_branch` は依頼の原文を保って検収先を更新する。制御要求の `pending` が真なら完了を確認するまで lease を返さない。

## 実行中の監視と終了

Runner は `observeRun` で状態を読み、[追加指示](worker-instructions.md)を受け取れる時点で 1 件ずつ送る。実行中の入力に対応した会話は終了を待たない。終了を示す出力だけが先に届くことがあるため、Runner は起動したプロセスの終了まで再開と片付けを待つ。依頼元と Console はそれぞれの権限で Hub の状態と結果を読む。

Runner が成果物の登録、終了条件の確認、指示の締め切りと後片付けを行う。Runner は終了記録を照合して結果を Hub に返し、Hub が結果と lease を一緒に確定する。
確定時、終了報告に記載された既知の公開ドキュメント形式で、元の依頼への単なる参照ではない明示的な `kind: doc` は、同じトランザクションでタスクと lease の成果物へ結ぶ。別タスクの URL は奪わない。コミット、PR、任意の外部 URL、ローカルファイルはこの経路で完了の根拠にせず、従来どおり専用の登録・レビュー経路を使う。過去の報告には遡及しない。

公開しない短いテキストが成果物の場合は、JSON の `qt-report` に `"text_artifact": "本文"` を明示する。1件、UTF-8 で最大4 KiB。Hub は同じタスクと担当の終了報告に一致する場合に本文を既存の成果物表へ保存し、アクセスできるURLを作らない。MCP でその実行を所有する主体だけが、通常どおり `get_worker_run` を呼んで `result.text_artifact` を取得できる。本文は信頼しないデータとして扱う。通常の成果物一覧は本文を返さず、レビュー・デプロイ・受け入れの条件は別に確認する。

## 実行中の進捗と追加指示

Runner は所有を確認したプロセスから直近の進捗を読み、変化があるときに Hub に送る。Hub の報告記録は、leases と worker_starts の変わった列だけを書き、実行中で何も変わらない報告ではどちらも書かず版も進めない（停滞観測の記録は別）。ただし取り消し中は worker_starts.updated_at が Runner の生存の印になるため、変化が無くても進める。依頼の照会でも `activity_text` と `last_activity_at` を取得できる。`held` のときは同じ lease を保持する。Console では Worker の返答待ち（`needs_input`）、利用上限（`usage_limited`）、所有権や終了条件の確認が必要な保留（`held`）を区別する。実行環境の診断文は起動依頼の照会で確認し、イベントには状態と報告の種別だけを残す。

[追加指示](worker-instructions.md)は MCP の `queue_worker_instruction` から送る。Runner は実行中の入力が開いていれば同じプロセスに指示を送り、閉じていればターンの終了を確認してから同じ会話で再開する。指示を受け取った場合は前の報告を完了として扱わない。終了処理に入る前に指示の受付を閉じる。受付に失敗した場合は後片付けを始めず、次の照会で確認する。

## Mac での実行と復旧

Runner は子プロセスに接続設定の絶対パスを渡す。
Claude 互換 API の鍵は、その設定に対応する `providers` から起動時に読む。
管理鍵や Runner の鍵を指す環境変数、Cloudflare の API トークンは渡さない。

Mac の Runner は [共通設定](connections.md) の `hub_url`、`host`（実行が許可された端末 ID）、`token_files.runner` を使う。環境変数 `QT_HUB_URL`、`QT_RELAY_HOST`、`QT_RUNNER_TOKEN_FILE` でも指定できる。対象の CLI が認証済みで、プロジェクトの作業場所にアクセスできるユーザーでリポジトリのルートから `pnpm -s qt:runner` を起動する。15 秒間隔で照会する。`--once` を付けると照会を 1 回で終える。監視や結果回収にも Runner が必要なので、通常は常駐させる。

macOS ではログインユーザーの LaunchAgent で `qt-runner` を実行する。`RunAtLoad` と `KeepAlive` でログイン時と異常終了時に起動し、`AbandonProcessGroup` で Runner の再起動時も Worker を生かす。`SIGTERM` または `SIGINT` を受けると、新しい依頼の引き受けを止め、処理中の依頼の記録を終えてから終了する。ログには初回接続と再接続の成功を出す。確認には `qt-connection check runner` を使い、常駐中に別の Runner を起動しない。

- CLI は自ホストで実行する。準備、指示書、CLI の起動、結果の検証、後片付けには [Worker のライフサイクル](worker-lifecycle.md) と同じ処理を使う。
- 起動直前に `~/.local/share/quartetto/<kind>/<lease ID>/owner.json` に依頼、タスク、lease、種類、提供先、起動先を保存する。Mac の GUI セッションでは起動を仲介したコマンドと Worker の PID が異なるため、実行中のシェルが記録した PID を照合する。仲介プロセスが PID を書いてから30秒間は、Worker の PID の書き込みを待ち、他の依頼を処理する。書き込みがなければ照合が必要な状態にし、代わりの Worker を立ち上げない。既存の実行は指示書と PID のコマンドを照合して監視する。タスクの取り消し時には所有を確認したプロセスの子に停止を求め、終了記録を待つ。
- 起動失敗と終了結果は後片付けを済ませて `~/.local/state/quartetto/runner/` の SQLite に記録し、Hub への送信が済んだものを消す。Hub とホスト ID ごとに見回りを排他し、前回と同じ依頼・タスク・lease の未送信結果だけを再送する。結果送信中に Runner が停止しても、起動や後片付けを繰り返さない。
- 終了を確認できれば報告や失敗理由を記録し、閉じる条件を満たせば片付けて lease を返す。終了結果を確認できない場合は `held` にして再照合を続ける。時間経過を停止の証拠にはしない。例外として、`cancel` を受けた作業で Runner の生存報告と作業の記録がともに15分途絶えた場合は、Hub が取り消し済みにして lease を返す。起動記録そのものが失われた場合は人による確認が必要。ただし `starting` または `held` の依頼で、Hub にも起動の報告（作業フォルダや会話の担当）が無く `owner.json` も無ければ、Worker を起こす前に Runner が止まったと分かる。同じ台の Runner は一度に 1 つしか回らないので、後片付けを行ってから `failed`（`launch_not_recorded`、取り消し済みなら `cancelled` か `task_cancelled`）を報告して lease を返す。
- `apps/hub/test/starts.test.ts` は隔離した Hub とテスト用 CLI で二重登録、競合、起動直後の強制終了、PID の不一致、引き継ぎ、実行ファイルがない場合の回収を確かめる。
- `apps/hub/test/mcp-runner-e2e.test.ts` は MCP から依頼を二重に送り、隔離した Hub と実 Runner プロセスでテスト用 Codex CLI を一度だけ起動する。起動報告前の Runner 強制終了と復旧、成果物の照会、署名付き完了通知が一度だけ届くことまで検証する。本番の AI アカウントや webhook には接続しない。

## 起動先の照合

`AGENT_CATALOG` の `runner` が実行するアダプターを決める。プロセス型は作業ごとの `run_dir` を持つ。ブラウザ型は `profile.thread` に URL のフィールド、操作ホストのフィールド、URL の検証関数を持つ。Hub の起動報告、Runner の復旧、承認の宛先確認には `worker-target.ts` の同じ照合を使う。操作ホストか会話のどちらかが変わっていれば承認を引き継がない。Console も検証を通った URL だけをリンクにする。

ブラウザ型の担当は `adapters/registry.ts` で `ThreadControl` を提供する。接続可能な操作ホスト、起動報告を失ったときに同じ会話を特定する処理、停止を確認する条件をここから取得する。操作先に接続できない Runner はその担当の依頼を取得しない。終了確認まで作業場所を確保し続ける。
