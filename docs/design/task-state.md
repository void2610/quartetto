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
| `done` | 完了 | Worker が済みで外れ（開いた PR は無い）、タスクに成果物の URL がある、結びついた PR がマージされた、または人の手の作業に `human_done` の成果物が付いた |
| `interrupted` | 中断 | Worker が済まずに外れた（開いた PR は無い）、または PR がマージされずに閉じられた |
| `cancelled` | 取り消し | 取り消した |

## 2. 出来事と移り方

出来事は Hub の `events` にあるものをそのまま使う。状態は `packages/core/src/pure/task-state.ts` の `foldTaskState` が、出来事を古い順にたどって決める。

| 出来事 (`events.type`) | 移る先 |
|---|---|
| `lease.acquired` | 進行中 |
| `lease.released`（最後の Worker、理由が `closed` か `reassigned`） | 開いた PR があればレビュー、無ければ、成果物の URL があれば完了、無ければ中断（理由 `no_deliverable`） |
| `lease.released`（最後の Worker、それ以外の理由。済む前に止めて閉じた `stopped`・起動の失敗・取り消しなど） | 開いた PR があればレビュー。無ければ、`stopped` で最後の作業開始（取得か `working`）の後に http(s) の成果物が付いていれば完了、それ以外は中断 |
| `worker.status` の `finished`（最後の Worker。報告の `report_status` が `done`。使い回しのため lease は開いたまま） | 開いた PR があればレビュー、無ければ、成果物の URL があれば完了、無ければ中断（理由 `no_deliverable`）。その lease を後で閉じても変えない |
| `worker.status` の `finished`（報告の `report_status` が `needs_input` か `blocked`） | 変えない（Worker は手を止めただけで、作業は済んでいない） |
| 終えた Worker の `worker.status` の `working` | 進行中に戻る |
| `artifact`（kind が pr。Worker がいないとき） | 開いた PR があればレビュー、すべて閉じてマージがあれば完了、マージが無ければ中断 |
| `artifact`（ref が http(s)。kind は問わない） | 状態は変えない。完了の関門で成果物の URL として数える |
| `artifact`（kind が `human_done`） | 完了（開いた PR があればレビュー。取り消しは変えない） |
| 関門の中断に URL の成果物が付く | 完了（開いた PR があればレビュー） |
| `task.human_request` | 待ち（頼む前の状態を覚える） |
| `task.human_answered` | 頼む前の状態（その間に Worker が付いていれば進行中） |
| `task.cancelled` | 取り消し |
| `task.reopened` | 未着手（Worker が付いていれば進行中。報告して終えた後も lease を持つ Worker も付いているに数える） |
| `task.state_seed` | 書かれた状態（状態機械を入れる前のタスクの引き継ぎ） |
| `task.symptom_added`・`task.symptom_dropped` | 変えない。取り下げていない症状の数を数え、受け取りの関門に使う。すべて取り下げたら受け取り待ちを解く |
| `task.accepted` | 受け取り待ちなら、待たなければ移っていた先（完了かレビュー） |

- Worker が付いている間は、PR が開いてもマージされても進行中のままにする。
- 済まずに外れても、開いた PR があればレビューにする。Worker のいないタスクの状態は PR で決める（`artifact` の行と同じ決まり）ので、ここで中断にしても PR が次に動けばレビューへ移るため。PR を閉じれば中断、マージすれば完了になる。
- 待ちの間に最後の Worker が外れても、答えが来るまで待ちのままにする。外れた結果（レビュー・完了・中断）は、答えの後に移る先になる。
- 取り消しの後に PR が動いても、取り消しのままにする。Worker が付けば進行中に戻る。

## 2.1 完了の関門（成果物の URL）

- 成果物の URL は `packages/core/src/pure/deliverable.ts` の `deliverableUrls` が決める。報告の `pr` と、artifacts のうち ref が `http://` か `https://` で始まるものが成果物で、種類は `pr`（GitHub の PR）・`commit`（コミットの URL）・`doc`（Artifact や共有リンク）・`url`（そのほか）の4つ。種類が書かれていない URL は `url` として扱う。
- 「完了」に移るところ（`finished` の `done` と、`lease.released` の `closed` / `reassigned`）では、タスクに ref が http(s) の成果物が1つも無ければ完了にせず中断にし、経過の `task.status` に `reason: "no_deliverable"` を残す。PR のマージで完了になるときは、PR そのものが成果物なのでそのまま完了にする。
- Hub の `recomputeTaskState` は、出来事に加えてタスクに付いた成果物（artifacts の行）も関門に数える。state の無い登録では出来事にならないためである。
- Worker の報告の関門は mod が持つ。`status: done` の報告で `deliverableUrls` が空なら、mod は完了として受けず、Worker の状態を `needs_input` にして（Hub の `worker.status` の `report_status` も `needs_input` で記録する）、「完了の報告に成果物の URL がありません。コードの作業は PR かコミットの URL、調べ物は Artifact などのリンクを artifacts に入れて、報告を出し直してください」という文を Worker へ送り直す。URL のある報告は、pr と URL の artifacts を PUT /v1/artifacts でタスクの成果物に登録する（task_id・lease_id 付き。同じ URL は二重に登録しない）。
- 調べ物と文書（lease の `external_ref.work_kind` が `research` か `docs`）は、報告の本文を Conductor が Artifact にする決まりなので、`status: done` の報告に URL が無くても Worker へ送り直さない。mod は済んだ報告のまま `worker.status` を記録し（タスクはいったん `no_deliverable` の中断になる）、Conductor を「報告を Artifact にして kind: doc で付ける」で起こす。Conductor が成果物を登録すると、Hub が計算し直して完了にする。
- 関門で中断にしたタスクは、mod の起こしで Conductor に「成果物の URL が無いので完了にしていない」と出す（`task.status` の `reason: no_deliverable` を起こしの流れに載せる）。
- 人の手の作業のタスクは、成果物の URL の代わりに種類 `human_done` の成果物で完了にできる。`ref` は Hub にある記録の id で、人間の発言（`con_…`）か、そのタスクの出来事（`evt_<seq>`。Conductor が確かめた結果を `qt_event_add` で残したもの）のどちらかである。人の手の作業のタスクの見分けは `packages/core/src/pure/deliverable.ts` の `isHumanActionTask` の1か所で決める。`data.waiting_on` が `human` だったことがあり（いま `human` か、`task.human_request` の出来事がある）、`data.human_action` か `data.why_human` のどちらかを持つタスクである。いまの `data.waiting_on` が `condition` でも、条件待ちの間に `human_done` が付けば完了にする。
- Hub は `PUT /v1/artifacts` で `human_done` を登録するとき、タスクが人の手の作業のタスクであること、`ref` の記録が実在し、`con_…` なら人間の発言であること、`evt_…` ならそのタスクの出来事であることを確かめ、満たさなければ断る。ほかのタスクの関門は変えない。登録できたら出来事 `artifact` を足して状態を決め直し、完了にする（開いた PR があればレビュー）。
- Console の `go` の発言が人の手の作業のタスクに向き、文が済んだことを言うとき（判定は `isHumanDoneText` の1か所。「済んだ」「やった」「done」などと、タスクの `data.done_label` と同じ文）、Hub がその発言を `human_done` として自動で登録する。
- Conductor は `qt_artifact_upsert` で `human_done` を登録でき、`qt_work_end` の `deliverables` に渡しても閉じられる。

## 2.2 人間の言った症状

人間の言葉: 「何度も同じこと言わせるな。museに言ったから終わりじゃねぇって。仕事しないmuseを監督することがお前の仕事だ。お前が忘れてて検証してなかったからまだ直ってないんだろ？」

- 人間が言った症状は、タスクの notes の文とは別に、表 `task_symptoms` に1件ずつ持つ。受け取りのときに1件ずつ見るためである。
- `POST /v1/tasks/:id/symptoms` で写す。Console の発言は `message_id`（`con_…`）を渡し、Hub が発言の原文と言われた時刻（`said_at`）をそのまま写す。Conductor の言い換えは入らない。Console 以外の出どころ（Muse のスレッドの人間の発言など）は `words` と `source` を渡す。場面（例：ADS の傾け）は Conductor の読みとして `scene` に書く。
- 同じ発言を同じタスクに二度写しても1件のまま。文の無い発言（go・stop など）は断る。
- 人間が取り下げた症状と写し違いは `POST /v1/tasks/:id/symptoms/:sid/drop`（`reason` が要る）で外す。行は消さず `dropped_at` と理由を残す。
- 写す・外すは、経過に `task.symptom_added`・`task.symptom_dropped` として残る。状態は変えない。
- `GET /v1/tasks/:id` の `symptoms` に、取り下げていない症状を言われた順に返す。
- 受け取りは `POST /v1/tasks/:id/acceptances`。`checks` に、開いた症状のすべてについて、判定（`fixed`・`remains`）・見た画像（`images`）・その場面のコマ（`frames`）を書く。開いた症状が1件でも抜けていれば、抜けた症状の原文を挙げて断る（`details.missing`）。このタスクの開いた症状でない id も断る。
- 判定がすべて `fixed` なら経過に `task.accepted`、1件でも `remains` なら `task.acceptance_failed` を残し、残る症状の原文を `remaining` で返す。どちらも `checks` をそのまま残す。
- Conductor は mod の `qt_task_accept` で受け取る。mod は、Conductor のメインのループが Read で開いた画像のパスと時刻を覚えておき、`images` のどれかが最後の Worker の済みの報告（見当たらなければ最後に作業を渡した時刻）より後に開いたものでなければ、Hub へ送らずに断る。動画とサブエージェントの Read は数えない。症状を言った発言への返事（`qt_console_reply`）に `symptom_task_id` を渡せば、返事と同時にその発言を症状に写す。
- 人間が動画で見て判断するプロジェクトは、Hub の projects の `config.deliverable_view` を `video` にする。mod は、判定がすべて `fixed` の受け取りで、タスクに `doc` か `video` の成果物（その版の録画を載せたページ）が無ければ、Hub へ送らずに断る。コミットの URL だけでは、Console の成果物から動画を開けないためである。
- 受け取りの関門：取り下げていない症状のあるタスクは、完了かレビューに移るところ（`finished` の `done`、`lease.released` の `closed` / `reassigned`、済まずに外れて開いた PR がある、関門の中断に URL が付く）で、受け取りが無ければ進行中に留める（`foldTaskStateDetail` の理由は `awaiting_acceptance`）。成果物の URL の関門が先にかかる。
- 閉じる関門：`qt_exec_close` は段 `symptom-acceptance`（worker-lifecycle.md）で、症状のあるタスクの済みを報告した Worker を、最後の報告の後に受け取らないまま閉じようとしたら断る。`qt_work_end`（finished）も、作業を始めた後の受け取りが無ければ断る。どちらも症状の原文を挙げる。
- 症状のあるタスクの Worker が済みを報告すると、mod は起こしの文に、そのタスクの症状を原文で番号つきに並べ（場面があれば添える）、それぞれの場面のコマの一覧画像を見て `qt_task_accept` で判定を付けるよう書く。
- 受け取りは、最後に作業を渡した後のものだけが効く。`lease.acquired`・終えた Worker の `working`・`task.reopened` で受け取りを消し、次の報告でまた受け取りを待つ。症状を足したときも消す。
- 受け取り待ちの間に PR が開いても、レビューへは受け取ってから移す。人間が PR をマージしたら、受け取りを待たず完了にする。

## 3. Hub の作り

- 状態を動かす出来事を足したら、`apps/hub/src/task-state.ts` の `recomputeTaskState` が状態を決め直す。変わったときだけ `tasks.status` を書き、経過に `task.status`（from・to）を残す。
- 決め直すのは、lease の取得と返却、PR の artifact の状態の変化とタスクへの結びつけ、タスクの更新（取り消し・開き直し・頼みの出し入れ）、Console での頼みへの答えのとき。
- `status` を直接変えられるのは、取り消し（`cancelled`）と開き直し（`open`）だけ。ほかの値は 400 で断る。作るときも未着手で作る。
- 中断（`interrupted`）のタスクに `status` を付けずに `data.waiting_on` を `condition` か `hold` で書くと、Hub が開き直す。中断のままでは起こしが止まらず、待つ印が効かないため。
- 人間の返事を待つ出どころは2つ。`data.waiting_on` が `human` のタスクと、`ref` がそのタスク（`tsk_…`）の開いた `question_to_human`（判断のカード）。`syncHumanWait` が、どちらかが残っているかと、出来事の最後（`task.human_request` / `task.human_answered`）を突き合わせ、食い違うときだけ足して決め直す。
- 判断のカードを開く・done / dropped にする・Console で答える・答えを取り消すと、そのカードの `ref` のタスクに `syncHumanWait` を呼ぶ。出どころが複数あっても、最後の1つが無くなるまで待ちのままにする。
- 未着手のタスクの `data.waiting_on` は、状態を変えずに Conductor の起こし（mod の `unstartedTasks`）だけを変える。中断のタスクの「続けるか取り消すか」の起こしも、`human` と `hold` のものは出さない（控えた後に付いたものも、届ける前の見直しで落とす）。`human` は人間への知らせが拾うので起こさない。`hold` は人間が着手を止めたもので、人間が言うまで起こさない。タスクを `hold` にすると、Hub はそのタスクを `ref` に持つ open の followup の控えを閉じ（`dropped`）、出来事 `agenda.dropped_by_hold` に残す。止めで取り消された後でやることが、期限切れとして控えの画面と起こしに出続けないようにするため。`condition` は `data.condition` の条件が後の発言で消えていないかを見直させるため、6時間を過ぎたら起こす。ただし条件が別のタスクの済みなら `data.after_task` にその id を書き、そのタスクが済むまで（open・in_progress・waiting・review・interrupted の間）は起こさず、済んだら6時間を待たずに起こす。ほか（`conductor` など）と無しは2時間で起こす。起こしは同じ顔ぶれが残る間、2時間おきに出し直す。

## 4. 閉じたときの返却の理由

`qt_exec_close` は、その lease の Worker が済んだと報告したかで返却の理由を決める。

- 済んだ（見回りで見た状態が `finished`、または閉じる前に引き直したいまの状態が `finished`）: `closed`
- 済んでいない（報告が無い、報告の status が done でない、いまの状態が引けない）: `stopped`

報告で済みにした lease（`worker.status` の `finished` が Hub にある）は、`stopped` で閉じても状態を変えない。
`stopped` でも、その lease の最後の作業開始の後に http(s) の成果物がタスクに付いていれば、Hub は済み報告と同じく完了（開いた PR があればレビュー）にし、返却の理由そのものは `stopped` のままである。

## 5. Conductor 自身の作業

Conductor が自分で進める作業（Quartetto の中核など）も、Worker と同じ移り方に乗せる。実行先 `conductor`（kind も `conductor`）を Hub に登録し、`qt_work_begin` で lease を取り、`qt_work_end`（finished）で外す。`qt_work_end` は、タスクに http(s) の成果物も `human_done` も無ければ断って成果物の登録を求める。引数 `deliverables`（{kind, ref} の配列）を渡せば、先に登録してから外す。

## 6. 引き継ぎ

状態機械を入れる前のタスクは、出来事をたどっても今の状態にならない。`POST /v1/tasks/state-seed` を一度流し、出来事と今の状態が食い違うタスクにだけ `task.state_seed` を置く。

## 7. 取り消されたタスクの Worker

人間の言葉: 「森の庭なんか誰がいつやれって言った？？？」（取り消したタスクの Muse の lease が開いたまま残り、Conductor が指示を送り続けた）

- 取り消しの入口は2つ（Conductor の `qt_task_update`、Console での人間の操作）。どちらから来ても、mod の見回り（`cancelled-leases.ts` の `closeCancelledTaskLeases`。10分おき）が、active な lease の一覧と `cancelled` のタスクの一覧（新しい順の200件）を1回ずつ引いて突き合わせ、取り消されたタスクの lease を、段の片付け（`cancelled`）→ アダプターの `close` → lease の返却（`release_reason: task_cancelled`）で閉じる。閉じたことは起こしの「お知らせ」に1行出る。取り消されていないタスクの lease には触れない。
- `qt_exec_send` は、lease のタスクが `cancelled` なら、アダプターへ送らず `task_cancelled` のエラー（取り消された時刻つき）を返す。再開は人間の判断。
- 段は `worker-lifecycle.md` の `LIFECYCLE_STEPS` をそのまま使う。取り消し用の具体の処理は足していない。
