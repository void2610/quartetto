# Worker への追加指示

追加指示の宛先はタスク ID と lease ID の組で固定する。同じ会話を次のタスクに使う場合でも、指示は元の作業にだけ渡す。送信の単位は一つの依頼 ID と本文で、通信を再試行するときは同じ ID を使う。

入力できるタイミングは `WORKER_PROFILES` の `send` で宣言する。`midway` は作業中にも会話へ送れ、`after_turn` は実行中のターンが終わってからその会話を再開する。利用上限で止まっている間は送らない。新しいアダプターも同じ判定と操作テストを使う。

| 状態 | 意味 |
| --- | --- |
| `queued` | Hub が指示を保存し、送信できる時点を待っている |
| `sending` | 担当する実行元が指示を取得し、受け渡しを試みている |
| `delivered` | アダプターが既存の会話への送信または再開を受け付けた。指示の反映は結果で確認する |
| `failed` | 宛先の終了などで指示を送れなかった |
| `unknown` | 送信の成否を確定できない。重複を避けるため自動では再送しない |

## Hub と実行元のやり取り

D1 の `0056_worker_instructions.sql` まで適用する。`/v1/leases/:id/instructions` への POST は `request_id`、`task_id`、`text` を受け取る。GET は直近 50 件を新しい順に返す。一つの依頼 ID は一つの宛先と本文にだけ対応する。作業が閉じた後も同じ送信の再試行には以前の結果を返す。整理役の実行と終了済みのタスクは対象外。

- 実行元は `instruction_pending` がある作業で `POST …/claim` を呼ぶ。先頭の一件だけを取得できる。次のターンまで待つアダプターでは、現在のターンが終わるまで取得できない。Runner の担当作業では、指定ホストの認証と起動依頼 ID も照合する。
- `POST …/result` は取得時だけ渡す `delivery_id` を使う。同じ結果は再送してもよい。5 分を超えて結果が不明なままなら、次の取得時に `unknown` とする。指示の本文を自動で送り直すことはない。
- `POST …/seal` は後片付けの前に、状態を観測したときの `instruction_revision` と現在の版が同じで、送信待ちも送信中もないことを確認して受付を閉じる。これにより、指示が届いた直後に前の報告で作業を閉じるのを防ぐ。
- 取り消した作業の `queued` は `failed`、`sending` は `unknown` にする。タスクの取り消し後に会話を再開しない。

## 会話の引き継ぎ

Claude のローカル版とクラウド版は同じ手順で発言と操作のイベントを読み、セッション ID に送る。Muse は現在の作業スレッドを使う。非対話 CLI は毎回同じ実行ディレクトリを使い、ターンの終了記録を確認してから続きを送る。

| CLI | 会話を識別する値 | 再開時の指定 |
| --- | --- | --- |
| Codex | `thread_id` | `exec resume` |
| agy | `conversation_id` | `--conversation` |
| Claude API 互換 | `session_id` | `--resume` |

ログが長いと会話 ID は直近の出力に含まれないので、先頭も読む。再開時に同じ ID をファイルに保存してから、前回の出力・エラー・完了報告を消す。会話を特定できない場合は新しい会話を作らずに送信失敗とする。

## Conductor からの操作

`qt_exec_send` は `text` と `lease_id` を受け、`instruction.state` と `instruction.timing` を返す。明示した `request_id` か呼び出し元の `tool_use_id` を再送の識別に使う。`qt_exec_status` の `instructions` で依頼ごとの結果を確認できる。承認と拒否の操作は指示の本文から推測しない。

Mod が管理する Worker は送信時と見回り時に指示を取り出す。Runner の担当分では Conductor は登録と照会だけを行う。Hub の更新前の環境では Conductor は従来どおりアダプターに直接送る。

## 進捗

D1 の `0057_worker_activity.sql` は、作業中の `activity_text` が変化したときだけ `worker.activity` を記録する。担当と現在の状態は `worker.status`、最後の動きは `last_activity_at` で確認する。時刻しか変わっていないときは同じ文章を重ねない。進捗の本文は先頭の 1 行から最大 120 文字とし、認証ヘッダーや接続鍵の形式を含む行を伏せる。

## Console からの操作

Console の `POST /api/worker-instructions` は Access で認証した JSON のみを受け、サービスバインディングから Hub へ送る。Conductor と同じく `request_id`、`task_id`、`lease_id`、本文を渡す。受付後の状態は Hub が決める。履歴の本文は全体のスナップショットには含めず、タスク詳細で直近 50 件を新しい順に返す。成果物の参照で表示する他のタスクの担当には送信できない。

ConsoleInbox は画面からの待ち受けに `view` タグを付ける。作業の進捗と指示の受け渡しは画面だけに知らせる。指示の登録は Conductor にも知らせ、通常の見回りでも未送信の指示を拾う。
