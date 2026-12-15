# Claude Code に依存しない Worker 起動

普段の Conductor は Claude Code の Mod が担当する。依頼の整理や優先順位の判断は呼び出し元に残し、明示的に登録した作業の起動と監視を Hub とホストが引き受ける。通常のタスク作成や lease の取得だけでは自動実行しない。

## Hub の責務

- `POST /v1/starts` は `request_id` と入力を保存し、同じトランザクションでタスクを作る。同じ内容を再送すると既存の状態を返す。ID が同じで内容が違う場合は 409 を返す。Quartetto 自身の改善を除き、人間の発言を示す `human_message_id` が必要。
- `GET /v1/starts/:id` は起動状態、タスクの状態、待機・失敗の理由、Worker の参照、終了結果を返す。`finished` は報告を受け取った状態。タスクの完了は [タスクの状態遷移](task-state.md) に従い、成果物や検収が必要な場合がある。
- `GET /v1/runner/:host/poll` で自ホストが所有する実行とキューの先頭を調べる。起動権は `POST /v1/runner/:host/:id/claim` が返した `start` に限る。候補、要求能力、容量、プロジェクト排他は通常の lease と同じ判定を使う。Runner は同じ作業場所の二重使用を避けるため同一ホスト・同一プロジェクトを専有する。待機中は理由を保存し、別の依頼にも順番を回す。
- 取得時に `queued` から `starting` への遷移、lease の発行、取得イベントをまとめて確定する。取得応答を再生すると二重起動につながるため、一般の HTTP 冪等キーのキャッシュからは除外する。
- `POST /v1/runner/:host/:id/report` はホスト・lease・版が一致したときだけ状態、参照、イベントを一緒に更新する。`running` と `held` では lease を保持し、`finished` と `failed` で返す。通常の Mod は所有者の異なる lease を操作しない。

## Dot や Codex から依頼する

Hub の D1 には `0054_worker_starts.sql` まで適用する。Hub の `START_RUNNER_HOST` には Runner を動かす Mac の登録済みホスト ID、シークレット `START_REQUEST_TOKEN` には依頼用の鍵を設定する。Runner の指定がない Hub は新規の起動依頼を受け付けない。

呼び出し元には `QT_HUB_URL` と `QT_REQUEST_TOKEN_FILE` を設定する。後者は依頼用の鍵だけを書いた、本人だけが読めるファイルのパス。鍵が使える範囲は依頼の登録と ID を指定した照会に限る。プロジェクトの設定変更やホストの操作には使えない。

リポジトリのルートで Node.js 24 と pnpm を使う。同じ依頼の再送には同じ ID と同じ本文を使う。登録が返った時点で CLI と依頼元のセッションを終了できる。

```sh
pnpm -s qt:request submit <<'JSON'
{"request_id":"readme-review-01","project_id":"quartetto","goal":"README の起動手順を確認する。ファイルは変更しない","acceptance":["不足している手順を報告する"]}
JSON
pnpm -s qt:request status readme-review-01
```
