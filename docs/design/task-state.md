# タスクの状態機械

タスクの状態は、Conductor が手で付けない。そのタスクに起きた出来事を古い順にたどり、Hub が決める。状態とその裏付け（Worker・PR・頼み）が食い違わないようにするためである。

人間の言葉:

- 「お前が状態を決めるのはおかしいだろ。各タスクの状態はステートマシンであって条件で記述できるよね」
- 「「最期の状態が取り消し」だろ？？？」
- 「レビュー状態なのに成果物がないのもおかしいしさ。何をレビューしろってんだよ」

## 1. 状態

| 値 | 表示 | 意味 |
|---|---|---|
| `open` | 未着手 | まだ誰も手を付けていない、または開き直した |
| `in_progress` | 進行中 | Worker（Conductor 自身を含む）が付いている |
| `waiting` | 待ち | 人間にしかできない頼み（`waiting_on: human`）か、タスクに結びついた判断のカード（開いた `question_to_human`）を出し、答えを待っている |
| `review` | レビュー | 結びついた PR が開いていて、マージを待っている |
| `done` | 完了 | Worker が済みで外れた（開いた PR は無い）、または結びついた PR がマージされた |
| `interrupted` | 中断 | Worker が済まずに外れた（開いた PR は無い）、または PR がマージされずに閉じられた |
| `cancelled` | 取り消し | 取り消した |

## 2. 出来事と移り方

出来事は Hub の `events` にあるものをそのまま使う。状態は `packages/core/src/pure/task-state.ts` の `foldTaskState` が、出来事を古い順にたどって決める。

| 出来事 (`events.type`) | 移る先 |
|---|---|
| `lease.acquired` | 進行中 |
| `lease.released`（最後の Worker、理由が `closed` か `reassigned`） | 開いた PR があればレビュー、無ければ完了 |
| `lease.released`（最後の Worker、それ以外の理由。済む前に止めて閉じた `stopped`・起動の失敗・取り消しなど） | 開いた PR があればレビュー、無ければ中断 |
| `worker.status` の `finished`（最後の Worker。報告の `report_status` が `done`。使い回しのため lease は開いたまま） | 開いた PR があればレビュー、無ければ完了。その lease を後で閉じても変えない |
| `worker.status` の `finished`（報告の `report_status` が `needs_input` か `blocked`） | 変えない（Worker は手を止めただけで、作業は済んでいない） |
| 終えた Worker の `worker.status` の `working` | 進行中に戻る |
| `artifact`（kind が pr。Worker がいないとき） | 開いた PR があればレビュー、すべて閉じてマージがあれば完了、マージが無ければ中断 |
| `task.human_request` | 待ち（頼む前の状態を覚える） |
| `task.human_answered` | 頼む前の状態（その間に Worker が付いていれば進行中） |
| `task.cancelled` | 取り消し |
| `task.reopened` | 未着手（Worker が付いていれば進行中。報告して終えた後も lease を持つ Worker も付いているに数える） |
| `task.state_seed` | 書かれた状態（状態機械を入れる前のタスクの引き継ぎ） |

- Worker が付いている間は、PR が開いてもマージされても進行中のままにする。
- 済まずに外れても、開いた PR があればレビューにする。Worker のいないタスクの状態は PR で決める（`artifact` の行と同じ決まり）ので、ここで中断にしても PR が次に動けばレビューへ移るため。PR を閉じれば中断、マージすれば完了になる。
- 待ちの間に最後の Worker が外れても、答えが来るまで待ちのままにする。外れた結果（レビュー・完了・中断）は、答えの後に移る先になる。
- 取り消しの後に PR が動いても、取り消しのままにする。Worker が付けば進行中に戻る。

## 3. Hub の作り

- 状態を動かす出来事を足したら、`apps/hub/src/task-state.ts` の `recomputeTaskState` が状態を決め直す。変わったときだけ `tasks.status` を書き、経過に `task.status`（from・to）を残す。
- 決め直すのは、lease の取得と返却、PR の artifact の状態の変化とタスクへの結びつけ、タスクの更新（取り消し・開き直し・頼みの出し入れ）、Console での頼みへの答えのとき。
- `status` を直接変えられるのは、取り消し（`cancelled`）と開き直し（`open`）だけ。ほかの値は 400 で断る。作るときも未着手で作る。
- 人間の返事を待つ出どころは2つ。`data.waiting_on` が `human` のタスクと、`ref` がそのタスク（`tsk_…`）の開いた `question_to_human`（判断のカード）。`syncHumanWait` が、どちらかが残っているかと、出来事の最後（`task.human_request` / `task.human_answered`）を突き合わせ、食い違うときだけ足して決め直す。
- 判断のカードを開く・done / dropped にする・Console で答える・答えを取り消すと、そのカードの `ref` のタスクに `syncHumanWait` を呼ぶ。出どころが複数あっても、最後の1つが無くなるまで待ちのままにする。
- 未着手のタスクの `data.waiting_on` は、状態を変えずに Conductor の起こし（mod の `unstartedTasks`）だけを変える。`human` は人間への知らせが拾うので起こさない。`hold` は人間が着手を止めたもので、人間が言うまで起こさない。`condition` は `data.condition` の条件が後の発言で消えていないかを見直させるため、6時間を過ぎたら起こす。ほか（`conductor` など）と無しは2時間で起こす。起こしは同じ顔ぶれが残る間、2時間おきに出し直す。

## 4. 閉じたときの返却の理由

`qt_exec_close` は、その lease の Worker が済んだと報告したかで返却の理由を決める。

- 済んだ（見回りで見た状態が `finished`、または閉じる前に引き直したいまの状態が `finished`）: `closed`
- 済んでいない（報告が無い、報告の status が done でない、いまの状態が引けない）: `stopped`

報告で済みにした lease（`worker.status` の `finished` が Hub にある）は、`stopped` で閉じても状態を変えない。

## 5. Conductor 自身の作業

Conductor が自分で進める作業（Quartetto の中核など）も、Worker と同じ移り方に乗せる。実行先 `conductor`（kind も `conductor`）を Hub に登録し、`qt_work_begin` で lease を取り、`qt_work_end`（finished）で外す。

## 6. 引き継ぎ

状態機械を入れる前のタスクは、出来事をたどっても今の状態にならない。`POST /v1/tasks/state-seed` を一度流し、出来事と今の状態が食い違うタスクにだけ `task.state_seed` を置く。

## 7. 取り消されたタスクの Worker

人間の言葉: 「森の庭なんか誰がいつやれって言った？？？」（取り消したタスクの Muse の lease が開いたまま残り、Conductor が指示を送り続けた）

- 取り消しの入口は2つ（Conductor の `qt_task_update`、Console での人間の操作）。どちらから来ても、mod の見回り（`cancelled-leases.ts` の `closeCancelledTaskLeases`。10分おき）が、active な lease の一覧と `cancelled` のタスクの一覧（新しい順の200件）を1回ずつ引いて突き合わせ、取り消されたタスクの lease を、段の片付け（`cancelled`）→ アダプターの `close` → lease の返却（`release_reason: task_cancelled`）で閉じる。閉じたことは起こしの「お知らせ」に1行出る。取り消されていないタスクの lease には触れない。
- `qt_exec_send` は、lease のタスクが `cancelled` なら、アダプターへ送らず `task_cancelled` のエラー（取り消された時刻つき）を返す。再開は人間の判断。
- 段は `worker-lifecycle.md` の `LIFECYCLE_STEPS` をそのまま使う。取り消し用の具体の処理は足していない。
