# タスクの状態機械

タスクの状態は、Hub が担当の割り当て、報告、成果物、PR、検収などの出来事から決める。依頼した対話エージェントや接続を替えても同じ記録を参照する。

[起動依頼](worker-starts.md) の受理、Worker の終了、タスクの完了はそれぞれ別の時点になる。MCP では `get_worker_start` で受付、`get_worker_run` で担当の実行、`get_task_status` でタスクを確認する。[`task.completed`](mcp-events.md#通知) はタスクが `done` に移ったときに届く。

## 1. 状態

| 値 | 表示 | 意味 |
|---|---|---|
| `open` | 未着手 | まだ誰も手を付けていない、または開き直した |
| `in_progress` | 進行中 | 作業の担当が付いている |
| `waiting` | 待ち | 人間にしかできない頼み（`waiting_on: human`）か、タスクに結びついた判断のカード（開いた `question_to_human`）を出し、答えを待っている |
| `review` | レビュー | 結びついた PR が開いていて、マージを待っている |
| `deploy_waiting` | デプロイ待ち | 作業は済んだが、デプロイの面を変えたコミットを本番のデプロイの記録がまだ含んでいない（2.3） |
| `done` | 完了 | Worker が済みで外れ（開いた PR は無い）、タスクに成果物がある、結びついた PR がマージされた、または人の手の作業に `human_done` の成果物が付いた |
| `interrupted` | 中断 | Worker が済まずに外れた（開いた PR は無い）、または PR がマージされずに閉じられた |
| `cancelled` | 取り消し | 取り消した |

## 2. 出来事と移り方

出来事は Hub の `events` にあるものをそのまま使う。状態は `packages/core/src/pure/task-state.ts` の `foldTaskState` が、出来事を古い順にたどって決める。

| 出来事 (`events.type`) | 移る先 |
|---|---|
| `lease.acquired` | 進行中。別のタスクからの付け替えは元のタスクに `lease.released`（`stopped`）、新しいタスクに `lease.acquired` を記録し、進捗は引き継がない。Hub は現在の担当と異なるタスクへの `worker.status` を拒否する |
| `lease.released`（最後の Worker、理由が `closed` か `reassigned`） | 開いた PR があればレビュー、無ければ、成果物の URL があれば完了、無ければ中断（理由 `no_deliverable`） |
| `lease.released`（最後の Worker、それ以外の理由。済む前に止めて閉じた `stopped`・起動の失敗・取り消しなど） | 開いた PR があればレビュー。無ければ、`stopped` で最後の作業開始（取得か `working`）の後に http(s) の成果物が付いていれば完了、それ以外は中断 |
| `worker.status` の `finished`（最後の Worker。報告の `report_status` が `done`。使い回しのため lease は開いたまま） | 開いた PR があればレビュー、無ければ、成果物の URL があれば完了、無ければ中断（理由 `no_deliverable`）。その lease を後で閉じても変えない |
| `worker.status` の `finished`（報告の `report_status` が `needs_input` か `blocked`） | 変えない（Worker は手を止めただけで、作業は済んでいない） |
| 終えた Worker の `worker.status` の `working` | 進行中に戻る |
| `artifact`（kind が pr。Worker がいないとき） | 開いた PR があればレビュー、すべて閉じてマージがあれば完了、マージが無ければ中断 |
| `artifact`（ref が http(s)。kind は問わない） | 状態は変えない。完了の関門で成果物の URL として数える |
| `artifact`（kind が `human_done`） | 完了（開いた PR があればレビュー。取り消しは変えない） |
| 成果物不足での中断後に URL や検証済みの本文が付く | 完了（開いた PR があればレビュー） |
| `task.human_request` | 待ち（頼む前の状態を覚える） |
| `task.human_answered` | 頼む前の状態（その間に Worker が付いていれば進行中） |
| `task.cancelled` | 取り消し |
| `task.reopened` | 未着手（Worker が付いていれば進行中。報告して終えた後も lease を持つ Worker も付いているに数える） |
| `task.state_seed` | 書かれた状態（状態機械を入れる前のタスクの引き継ぎ） |
| `task.symptom_added`・`task.symptom_dropped` | 変えない。取り下げていない症状の数を数え、受け取りの関門に使う。すべて取り下げたら受け取り待ちを解く |
| `task.accepted` | 受け取り待ちなら、待たなければ移っていた先（完了かレビュー） |
| `deploy.recorded` | 変えない。面ごとの最新のデプロイの記録（版と含むコミット）として、デプロイの関門に使う |
| `deploy.satisfied` | 変えない。そのコミットがその面のデプロイに含まれたことを残し、後の記録で待ちに戻さない |

- Worker が付いている間は、PR が開いてもマージされても進行中のままにする。
- 済まずに外れても、開いた PR があればレビューにする。Worker のいないタスクの状態は PR で決める（`artifact` の行と同じ決まり）ので、ここで中断にしても PR が次に動けばレビューへ移るため。PR を閉じれば中断、マージすれば完了になる。
- 待ちの間に最後の Worker が外れても、答えが来るまで待ちのままにする。外れた結果（レビュー・完了・中断）は、答えの後に移る先になる。
- 取り消しの後に PR が動いても、取り消しのままにする。Worker が付けば進行中に戻る。

## 完了の条件

- Worker の完了報告や担当の通常終了は、関連付いた成果物と一緒に判定する。成果物の URL や [非公開テキスト](worker-starts.md#実行中の監視と終了) の登録イベントがあれば完了の根拠になる。本文はイベントには含めない。成果物がなく `no_deliverable` で中断したときは、報告とタスクへの関連付けを確認する。
- 開いている PR があれば [レビュー](pr-tracking.md) が残る。検収や配信が必要な場合も、Worker の報告と最終的な完了時刻は一致しない。
- [Console](console/README.md#タスクを操作する) と MCP の `console_complete_human_task` は、現在 `waiting_on: "human"` で人の作業を待つタスクの完了を記録する。最新の更新時刻、未回答の質問、起動待ちの依頼、実行中の担当を確認する。Hub は確認した出来事と `human_done` の成果物を関連付ける。新しい記録では同じタスクの `evt_<seq>` を使う。

## 判断と中断からの復帰

質問への回答と手作業の完了は別の操作。`console_answer_question` は `question_to_human` の選択肢を記録し、取り消すときは `answer: null` を指定する。質問とタスクの状態は再計算される。実行中の Worker に届く追加指示や [実行権限の確認](mcp-approvals.md) とは区別する。

中断したタスクは、現在の担当と起動待ちの依頼がないことを確かめて `console_reopen_task` で未着手に戻せる。元の実行の状態や報告は変更しない。次の作業が必要なら [既存タスクへの起動](mcp-events.md#既存タスクへの起動) を別途依頼する。

## 症状と検収

登録時に人が伝えた症状を残す場合、Hub の `POST /v1/tasks/:id/symptoms` は原文 `words` と出所 `source`、任意の場面 `scene` を受け取る。`GET /v1/tasks/:id` の `symptoms` で有効な項目を確認できる。

`POST /v1/tasks/:id/acceptances` の `checks` は症状の ID と照合する。確認が不足すれば `task.acceptance_failed`、すべて確認できれば `task.accepted` を記録する。対象外になった項目は `POST /v1/tasks/:id/symptoms/:sid/drop` で理由を残して取り下げる。検収待ちのタスクは `awaiting_acceptance` の判定に従う。

## デプロイ待ち

本番反映の対象は `hub` と `console`。`packages/core/src/pure/deploy.ts` の `DEPLOY_SURFACES` が対象のパスを定義する。変更のあるコミットが対応する面の本番配信記録に含まれるまで `deploy_waiting` になる。`deploy.satisfied` の記録があるコミットは、さらに新しい版を配信しても待ちに戻らない。

## 状態の再計算

`apps/hub/src/task-state.ts` が `events` を古い順に取得し、関連する成果物と配信記録を合わせて `foldTaskStateDetail` に渡す。状態を変える出来事を追加したときは、記録側と再計算側の両方に反映する。

タスクを取り消すと、Runner が実行中の Worker の停止を確認して lease を閉じる。取り消されたタスクへの追加指示は送信しない。
