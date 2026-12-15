# Conductor の起こし方

Conductor は起こされるたびに約42万トークンの文脈を読み直す。起こす回数を減らしつつ、Console の人間の発言は秒で届ける。

## 1. いまの起こし方

コード (mods/conductor/src) を読んで洗い出した事実。

| # | 経路 | 契機 | 文の形 | 間隔 | 重複の防ぎ方 |
|---|---|---|---|---|---|
| A | `wakeOnSessionStart` (wake.ts) | セッションの開始 (最初の prompt.submit か session.start) | `[qt-wake] 起動し直しました…` + 起動後にやること + lease 一覧 + 期限の agenda + ブリーフ | セッションに1回 | `reg.wakeStarted` |
| B | `wakeTick` (wake.ts) | 120 秒ごとの見回り。B12 の使用量測定は別のタイマーで毎分判定 | `[qt-wake] 確認してください:` + 理由の箇条書き + ブリーフ | 最短 5 分 (使用量の変化は例外) | `state.wakeLog` の鍵 (直近 200 件・メモリのみ) |
| C | `consoleWaitLoop` (console-wait.ts) | ConsoleInbox への長命の WebSocket に知らせが届き、未読を取り込んだ | `[qt-wake] 人間（Console・id）から：…` + 添付 + ブリーフ | 発言1件ごとに1回。間隔なし | Hub の pick。ターンの途中は見送り |
| D | `wakeTick` 内の未読 (CN-08) | 見回りで未読の発言を見つけた | C と同じ | 発言1件ごとに1回 | Hub の pick |
| E | `confirmAndRedeliver` (console-wait.ts) | 渡した発言の目印が 60 秒たっても会話に無い | C と同じ文を再送 (止めたセッションは asUser) | 60 秒ごと、最大 5 回 | 会話の直近 40 件の目印 |
| F | `deliverPendingConsoleMessages` (console-deliver.ts) | Conductor のツールの呼び出しが終わるたび | ツールの結果の context に `Console で人間が発言しました（id）：…` + ブリーフ | ツールの呼び出しごと。未確認の分は後続の結果ごとに載せ直す | Hub の pick + 目印 |
| G | `checkUnansweredConsole` (console-reply-guard.ts) | 未返事の発言があるのにほかのツールを呼んだ | 拒否の理由に発言の本文 | ツールの呼び出しごと | 返事で消える |
| H | `smokeAfterDeploy` (deploy-smoke.ts) | デプロイのコマンドが通った後のスモークが落ちた | `[qt-wake] デプロイ後のスモークが落ちました…` + ブリーフ | デプロイごと | なし |
| I | `prompt.context` (register.ts) | 毎ターン | `quartetto-context` のブロック (最初のターンは Console の直近 20 件も) | 毎ターン | なし (起こしはしないが毎回載る) |

B の理由 (wake.ts の `reasons`):

| # | 理由 | 鍵 |
|---|---|---|
| B1 | Hub のイベント `worker.status` が needs_input / usage_limited / finished / failed | `worker:lease:state:seq` |
| B2 | task の付いた PR が ci_failing / changes_requested / approved / merged / closed | `pr:ref:to:seq` |
| B2' | task の付いた PR の CI が通った (Hub の `pr.ci`。レビューの無いリポジトリではこれがマージ可の合図で、PR の状態は open のまま変わらない) | `pr:ref:ci_passed:seq` |
| B3 | `project.repo_changed` | `repo_changed:seq` |
| B9 | 開いている lease の Worker 側の中身 (状態・status の last_activity_at・Muse のスレッドの最後の発言・報告) が10分変わらない。状態・エージェントを問わず同じ決まりで見る (lease-motion.ts)。Conductor や mod が送ったこと (文・承認・拒否・止める) は動きに数えない。作業中の Muse だけは、5分変わらなければ先に mod が作業を止めずに急かし、その後も5分動かなければ起こす。急かしで作業は止めない (長いコマンドの最中を止めた 2026-12-12 の誤りのため)。スレッドと照合できた未完了の活動項目がある間、停止ボタンか panel の作業中表示が見える間、信号が読めず作業中か判定できない間は、30分まで急かさずに待つ (ツール実行中は停止ボタン自体が出ず、panel は「リンク済み」のままになる)。活動項目の照合は、送った時刻の一致に加え、会話側の跡か、項目・詳細に出る lease・task・作業ブランチ・作業場所の固有文字列を裏付けとする。裏付けが無ければ活動項目の文を経過に出さず `panel_state: unknown` とし、unknown 自体は止まりの判定を早めも遅らせもしない (会話の変化と `last_activity_at` だけで数える)。スレッドの経過の最後の行がコマンドの実行中 (「〜を実行しています」「〜は実行中です」) を示す間は、20分待ってからコマンドを止めずに急かす。Muse はその文をコマンドの区切りで読み (qt-muse は届いたかを後の見回りで照らす)、急かしても5分動かなければ起こして、止めるかは Conductor が決める。急かしの記録 (`lease.watch` の nudge) には、実行中のコマンドの頭を残す。同じ lease を30分のうちに2回急かしたら、同じ待ち方の繰り返しなので、2回目の急かしと一緒に起こしてやり方を指示し直させる (`nudge-repeated:lease:時刻`)。起こしの文には lease・エージェント・状態・送った後も変化が無いか・急かしたか・最後の発言・タスクの題を添え、最新の発言を読んで答え・次の指示・閉じを決めさせる。その状態の起こしが Conductor に届いて処理中なら止まりにせず、ターンが終わってから10分を数え直す (処理中でも30分で起こす)。動かないままなら1時間おきに起こし直す。タスクが人間の答えを待つ (waiting_on: human) 間は出さない。閉じた lease は active の一覧から消えるので出ない | `still:lease:動かなくなった時刻:回` |
| 担当待ち | プライマリの同時実行数などで待つタスクは、条件と ID を保存し、見回りで候補が空いたら再試行を促す。再起動後も待機を引き継ぐ。取り消し・保留・他の担当の着手後は知らせない | `primary-ready:task:since` |
| B10 | タスクが中断 (interrupted) のまま残っている。続けるか取り消すかを Conductor が決める | `task-interrupted:task:updated_at` |
| B17 | デプロイ待ち (deploy_waiting) のタスクが残っている。見回りで手元の `deployed.json` と Hub のデプロイの記録を同期してから、題と面で1件にまとめて出す。同じ顔ぶれでは2時間おきに出し直す | `tasks-deploy-waiting:task:面の並び:2時間の区切り` |
| B11 | Hub が追う PR のいまのコミットで、CI の結果が無いまま1時間を過ぎた (30分おきに洗う)。Conductor が CI を走らせる。GitHub Actions の workflow が無いリポジトリの PR は出さない (workflow の有無はリポジトリごとに1日1回だけ GitHub に問う) | `ci-missing:ref:head_sha` |
| B12 | タスクに結びつかない (task_id が無い) open な PR が、7日以上動いていない (1日1回、B11 と同じ `/v1/prs?state=open` の1回の問い合わせで洗い、1件にまとめて PR の番号・題・最後に動いた日を出す)。Conductor がタスクにして続けるか、閉じるかを決める | `prs-orphan:refs` |
| B14 | Hub が追う PR の CI が決まらないまま15分動かず、GitHub の check run が queued のまま走り出さない (in_progress が1つでもあれば出さない)。Hub の記録で絞った PR だけ、5分おきに `gh api repos/{repo}/commits/{sha}/check-runs` で確かめる | `ci-queued:ref:待っている check` |
| B14b | Hub に status: active で登録された各リポジトリの GitHub Actions の workflow run が、作られてから15分以上 queued / pending / waiting / requested のまま走り出さない (main の push や check run がまだ無い pending も拾う)。起こしの文にリポジトリ・ブランチ・ワークフロー名・run id・待ち始めを並べ、同じブランチ・ワークフローの古い待ちと、Hub で open でない PR のブランチの待ちは「取り消しの候補」に分ける (mod は取り消さない)。B14 で出した PR と重なる待ちは重ねない。**問い合わせ: 10分おきに、リポジトリごとに `gh api repos/{repo}/actions/runs?status={queued,pending,waiting,requested}&per_page=50` の4回。active が N 件なら 4N×6 = 24N 回/時 (N=10 で 240 回/時、上限 5000 の約5%)** | `workflow-queued:repo:run id:状態の並び` |
| B15 | `operations.runner_owners` で監視対象に設定した self-hosted ランナーが offline (30分おきに `gh api orgs/{org}/actions/runners`。組織の一覧が取れない owner は Hub が追うそのリポジトリの runners で見る)。待っている PR (B14 で見つけたもの) を1件にまとめて添える | `runner-offline:名前の並び` |
| B16 | ホストのうち ssh_host のある enabled なもの (自ホストと enabled: false は見ない) へ、10分おきに `ssh -o ConnectTimeout=5 host true` を投げ (host-alive.ts)、3回続けて届かない (約30分)。届かない間は1回だけ「要対応」に出し、最後に届いた時刻と、電源・ログオン・Windows Update の再起動を疑う旨を添える。届いたら「お知らせ」に戻ったと1行出し、数え直す | `host-down:host:最後に届いた時刻` / `host-up:host:時刻` |
| B13 | Worker の付いていない未着手 (open) のタスクが、何も待たずに2時間 (人間の答えから作ったものは30分) 放っておかれた (30分おきに洗い、1件にまとめて出す)。Conductor が空いているエージェントとホストの組へ配るか取り消す | `tasks-unstarted:ids` |
| B4 | アダプターの status が注意の状態へ変わった (needs_input・failed は 2 回続けて確認)。1行には needs_input の問いと failed の理由を添える。claude-local・claude-cloud は、済みのセッションの get_session がホストに届かないこと (`last_init_error.error_kind: computer_unreachable`、claude-local は `connection_status: disconnected` も) を示し、最後の応答に qt-report が無ければ、本文が読めない (needs_input) ではなく failed にし、理由に「ホスト <host> に届かず Worker が消えた。マシン・WSL の起動を確かめ、作業フォルダの変更を引き継いで付け直す」を入れる。Worker には催促しない | `worker:lease:state:poll:n` |
| B5 | status の取得が 2 回続けて失敗 (同じ失敗は 30 分黙る) | `status-fail:lease:時刻` |
| B6 | Muse の応答エラーが 3 回続いた (2 回までは mod が続きを頼む) | `worker:lease:museerror` |
| B7 | 報告の無いまま、やり直しの上限 2 回に達した | `worker:lease:noreport` |
| B9 | 人間の訂正・苦情 (rule_candidate) | `rule:id` |
| B10 | agenda の期限 / pool の停止明け | `agenda:id` / `pool:id:until` |
| B11 | gh の認証が切れて自動で直せない (API の上限は含めない。下の「GitHub の API の上限」) | `gh-auth:host:日付` |
| B12 | 使用量の水準が変わった (最短間隔の例外)。各枠を並行して測り、同じ枠の実行中はその枠だけを見送る。結果ごとに通知キューに登録する | `usage:pool:level:窓` |

ブリーフ (brief.ts `stateBrief`) は、起こす文と F の文の1件ごとに作り直して全部を添える。中身は Worker ごとの状態と経過・最後の動き、判断待ちの数、要対応の PR、未デプロイ、mod の古さ。作るたびに Hub の summary・task・`gh pr checks`・`git fetch` を呼ぶ。

### 問題

テストの道具 (mods/conductor/test の偽の Hub) で `wakeTick`・`consoleWaitOnce` を動かして確かめたもの:

- **間隔で落ちた理由が消える**: 前の起こしから 5 分以内に見つけた理由は起こさずに捨てる。イベントの cursor と status のキャッシュは先へ進むので、次の見回りでは出てこない。2 つの Worker が 2 分違いで finished になると、2 つ目はその後 30 分見回っても起こされなかった。
- **同じ変化が2つの出どころから来る**: B4 で見つけた変化を mod が Hub へ `worker.status` として書き、次の見回りでそれを B1 として別の鍵で読む (Hub の `GET /v1/events` は書き手で絞らない)。いまは 2 分後の見回りが 5 分の間隔の内で捨てるので二重には起こさないが、間隔の扱いを変えると二重になる。
- **発言の連打がそのまま起こしの数になる**: C・D は1件ごとに起こす。待ち受けに 3 件届くと `prompt.submit` が 3 回、ブリーフも 3 回添えられた。
- **起こしがたまる**: B・E・H は待機中かどうかを見ずに `prompt.submit` する。Conductor がツールを呼んだ直後 (ターンの途中) でも、見回りは Worker の finished で `prompt.submit` した。ターンの途中に渡した文はターンが終わるまで届かない (console-wait.ts の `isMidTurn` の注記) ので、ターンの後に古い文がまとめて届く。
- **ブリーフの繰り返し**: 起こす文1件ごとに全項目を作り直して添える (上の 3 件では 3 回とも同じ「いまの状態」)。F では同じターンの中で何度も添える。
- **数えていない**: `state.wakeLog` はメモリだけで、起こした回数を後から数えられない。

## 2. 新しい設計

### 2.1 全体

```
 待ち受け(C) ─┐
 見回り(B)  ──┼─▶ 出来事の受け口 enqueue() ─▶ 控え (wake-queue.json)
 ツール後(F) ─┤        ・鍵でまとめる              │
 デプロイ(H) ─┘        ・種類を決める              ▼
                                     送り出し flush()  ← 契機: 人間の発言 / 集め時間の終わり / turn.complete / 上限明け
                                        │ Conductor の様子で経路を選ぶ
                          ┌─────────────┼──────────────┐
                    ターンの途中       待機中         使用量の上限
                  人間だけツールの    prompt.submit    送らず控える
                  結果の context      を1回
```

起こす文は `flush()` だけが作る。出来事を見つけた側は `enqueue()` するだけで、`prompt.submit` もブリーフも呼ばない。

### 2.2 出来事の種類 (要件 1)

| 種類 | 出来事 | 扱い |
|---|---|---|
| 人間 | Console の発言・決定・完了にする | すぐ起こす (集め時間 5 秒) |
| 要対応 | Worker の needs_input / finished / failed / usage_limited、task の付いた PR の ci_failing / changes_requested / approved / merged / closed と CI の通過、Muse の応答エラー・報告なしの上限 (B6・B7)、status の取得失敗 (B5)、動かない lease と中断のタスク (B9・B10。Console には「止まっている」を出さず、Conductor が拾って動かす)、rule_candidate、agenda の期限、デプロイ後のスモークの失敗、gh の認証が直せない、Claude の使用量が上限に達した・明けた、起動し直し | 起こす (集め時間 30 秒、最短 5 分) |
| お知らせ | Worker の working / idle への変化、task の無い PR、repo_changed、pool の停止明け、使用量の上限以外の水準の変化、mod が自分で済ませたこと (続きを頼んだ・急かした・常駐を片付けた・gh を直した)、GitHub の API の上限に当たったこと | 起こさない。次の起こしに添える |

Conductor のターンの文と qt_console_reply が人間に判断を求める言い回し（「よければ言ってください」「どうしますか」「ご判断ください」など。「」と `` の中は除く）を含むと、禁じ語の仕組み（`forbidden-words.ts`）が qt_console_reply を断り、ターンの文を1回だけ差し戻して、判断は qt_agenda_add の kind question_to_human のカードで出すよう案内する。それ以外の言い回し（「言っていただければ」「あなたの返事を待っている」「お返事をお待ちしています」など、二人称や敬語で人間に答えを求めるもの）は、Hub に開いた判断のカード（question_to_human）が1枚も無ければ、ターンの終わりに要対応として積む（`text-ask.ts`）。「返事を待っています」だけでは数えない（Muse の返事を待つ文もある）。人の手の作業を頼む・待つ言い回し（「〜が出ているかを見てください」「確かめていただくのを待っています」「一言ください」など）は、開いた判断のカードも人間待ち（waiting_on: human）のタスクも無ければ同じく積む。判断は判断のカード、作業は人間待ちのタスクだけで出すので、次の起こしで出し直させる。

ターンの終わりに、動いている lease・開いた判断のカード・人間待ちのタスクがどれも無ければ、1回だけ要対応として積んで差し戻す（`idle-stop.ts`）。おすすめのある決めはその案で Worker を動かし、人間に選んでもらうものは判断のカードを出させる。同じ止まりの2回目以降は通し、人間の新しい発言が来るか3つのどれかが1つでも出たら再び差し戻せるようにする。差し戻しと通しは Hub の出来事（`conductor.idle_stop_bounced`・`conductor.idle_stop_passed`）に残す。Hub に読めないときは差し戻さずに通す。

repo_changed と pool の停止明けは、Conductor がその場ですることが無い (未デプロイはいまの状態に出る、止まった Worker は status で起こす) ので、お知らせにする。

### 2.3 経路を一つにする (要件 2)

- 出来事は鍵 `kind:ref:action` で控えに入れる。同じ鍵が既にあれば数と時刻だけ更新する。
- Worker の状態の変化は status の見回り (B4) だけを出どころにし、Hub のイベント `worker.status` は mod が書いた分を読まない (イベントに `source: "mod"` を付けて除く)。
- 見回りは2分おきなので、その間に始まって終わる Worker の作業は working を見ないまま finished に戻る。finished のまま報告 (qt-report の状態と要約の先頭) が変わったら、新しい作業があったとみなし、`worker.status` の working と finished を続けて書いて、finished を起こしに積み直す。Hub の状態機械はこれで報告の後に開き直したタスクも決め直せる。
- Console の発言は待ち受け・見回り・ツールの後のどれが先に見つけても Hub の pick で1回だけ控えに入る。控えから出すのは `flush()` だけ。
- **「止める」（action: stop、ref はタスクの id）は mod がその場で処理する。** pick した場で、そのタスクの active な lease の Worker をアダプターの `interrupt` で止め（lease は閉じない）、止めた・止められなかった・止め方が無い・Worker が居ないを、押した発言への返事（`POST /v1/console/replies`、`in_reply_to` は発言の id、qt_console_reply と同じ口）として Console の会話に出す。Conductor のモデルのターンは待たない。そのうえで発言は「人間」として控えに入れ、文に「人間が「止める」を押しました。」と mod の結果を添えて Conductor に知らせる（人間が何が違うかを書いたら、Conductor が Worker に伝えて続けさせる）。止めた lease は次の見回りで status を引き直す（`console-stop.ts`）。
- **「現状確認」（action: check、ref はタスクの id）も mod がその場で処理する。** pick した場で、そのタスクの active な lease ごとにアダプターの `status` を引き、lease とエージェント・状態（作業中・判断待ち・完了・失敗・使用量の上限で待機）・最後に動いた時刻（日本時間。status に無ければ lease の `last_activity_at`）・最新の発言（qt-report の塊を外す。finished は報告の要約、needs_input は問い。2000字で切る）を、押した発言への返事として出す（`console-check.ts`）。情報を引くだけなので Conductor は起こさない。発言は人間の節に入れず（返事のガードの未返事にも載らない）、mod が返事をした時点で delivered にし、起こしの「お知らせ」に1行だけ載せる。
- 鍵は控え (`~/.local/share/quartetto/wake-queue.json`) と一緒に残し、起動し直しても二度起こさない。復元は送りかけ・控え・現在の控えを key で統合し、目印が会話に出た送りかけは戻さず、復元後の控えを書き直す。控えの書き込みは直列化し、古い snapshot で上書きしない。

### 2.4 まとめて1回で渡す (要件 3)

- 人間の発言が来たら 5 秒待ってから送る (最初の発言から数える。伸ばさない)。その間の発言と、控えにある要対応・お知らせをすべて同じ1回に入れる。
- 要対応だけのときは、最初の出来事から 30 秒集めてから送る。前の起こしから 5 分たっていなければ、5 分になるまで集め続ける (捨てない)。
- 人間の発言も、ref のある note 以外 (go・answer・stop・retry) は同じ ref・同じ action を1件にし、すべての発言の id を delivered にする。`(3回)` のように数だけ出す。同じ ref で action が変わったら新しい方だけを残す (needs_input の後に finished なら finished だけ)。

### 2.5 起こす文の形 (要件 4)

```
[qt-wake] 人間 2・Worker 1・PR 1
■ 人間
- (msg_a1) 〜の件、どうなってる？
- (msg_a2) 決定 dec_9: B を選ぶ
■ Worker
- lse_12（muse・ログイン画面）needs_input：〜を許可してよいか
■ PR
- sample-team/quartetto#812 ci_failing（lse_12）
■ お知らせ
- lse_10 working に戻った / sample-team/foo#3 merged（task なし）
■ いまの状態（変わった分）
- 判断待ち 2 → 3
```

- 見出し、人間の発言、Worker・PR の変化、お知らせ、いまの状態の順。空の節は出さない。
- 見出しの行に数だけを出し、Conductor が節を読まずに重さを分かるようにする。
- 毎回同じ説明 (「確認してください」「意図と原因を考え…」など) は文に書かず、CLAUDE.md の判断指針に置く。
- ターンの途中に context で渡す文も同じ形で、節は「人間」だけにする。

### 2.6 いまの状態のまとめ (要件 5)

- 前に送ったまとめを控えに残し、変わった項目だけを `前 → 後` で出す。何も変わらなければ節ごと出さない。
- 項目: Worker ごとの状態 (経過時間は状態が変わったときだけ)、判断待ちの数、要対応の PR、未デプロイ、mod の古さ。
- 「最後の動き n 分前」は動かない lease の出来事 (B9) にだけ書き、まとめには載せない。
- 全部を出すのは、起動し直しの起こしと、文脈の圧縮の後の最初の起こしだけ。
- まとめは `flush()` で1回だけ作り、30 秒だけ使い回す (gh・git を毎回呼ばない)。

### 2.7 Conductor が動けないとき (要件 6)

| 様子 | 人間の発言 | 要対応・お知らせ |
|---|---|---|
| ターンの途中 (`conductorWorking` で、ターンの開始から30分以内) | 次のツールの結果の context に載せる (秒で届く)。目印が会話に出たら控えから消す | 控えに残す。`turn.complete` で `flush()` する |
| 待機中 | 5 秒集めて `prompt.submit` を1回 | 集め時間と最短間隔を守って `prompt.submit` を1回 |
| 使用量の上限 | 送らない (Console は上限の知らせを出し済み)。控えに残す | 控えに残す |
| 上限が明けた | 控えの全部を1回で送る (見出しに「上限の間にたまった分」) | 同じ |
| 人間がアプリで止めた | `asUser` で送る (FIX-69 と同じ) | 送らず、次の人間の発言に添える |

### 2.8 古い起こしをためない (要件 7)

- **送りかけは1つだけ**: 送った起こしの目印 (`[qt-wake] #連番`) が会話に出るまで、次の `prompt.submit` をしない。その間の出来事は控えに入り、次の1回にまとまる。目印が 60 秒出なければ同じ連番で送り直す (最大 5 回、超えたら Hub に失敗を記録)。
- **送る前に確かめ直す**: `flush()` の直前に、控えの要対応・お知らせがまだ成り立つかを見る。出来事は見つけたときに確かめの種類と相手 (`recheck: { check, refs, state }`) を持ち、確かめは種類ごとに登録した関数が、同じ種類の項目をまとめて1回で見る。判定は「そのまま出す」「お知らせへ落とす」「出さない」の3つ。

  | 種類 | 項目 | 確かめ | 成り立たないとき |
  |---|---|---|---|
  | `worker-state` | Worker の状態の変化 | 見回りのキャッシュの状態がまだそれか | お知らせへ落とす |
  | `pr-state` | task の付いた PR の状態 | いまの状態のまとめの「対応の要る PR」にまだあるか | お知らせへ落とす |
  | `task-status` | 中断のタスク・未着手のタスク | Hub の `GET /v1/tasks?status=…` (状態ごとに1回) にまだあるか。未着手はまとめた中の1件でも残っていれば残す | 出さない |
  | `lease-still` | 動かない lease (B9) | 見回りが残した動きの起点が、控えに入れたときのままか。変わっていなければ `lease-open` と同じく開いているか | 出さない |
  | `lease-open` | lease に結びつく項目 (Muse の応答エラー・報告なし、status の取得失敗、mod が急かした・続きを頼んだ・報告のやり直しを求めた) | Hub の `GET /v1/leases?status=active` (1回) にまだあるか | 出さない |
  | `agenda-open` | 期限の来た agenda・agenda に結びつく未処理の依頼 | Hub の `GET /v1/agenda?status=open` (1回) にまだあるか | 出さない |
  | `process` | Unity の膨らみ | その Mac で `ps -o pid= -p …` (Mac ごとに1回) にまだあるか | 出さない |

  Hub の問い合わせは `tasks_status`・`leases_active` の索引で引き、読むのはその状態の行だけ。確かめが読めなかった (Hub・ssh の失敗) 種類は落とさずに出す。確かめている間に控えへ入った項目は、確かめずにそのまま残す。
- **お知らせは古くなったら数だけ**: 2 時間より前のお知らせは本文を出さず `ほか n 件` にする。

### 2.9 起こした回数を数える (要件 8)

- `flush()` のたびに `~/.local/share/quartetto/wake.log` に1行 (JSON) 足す: 時刻・連番・契機 (人間 / 要対応 / 上限明け / 起動)・経路 (submit / context)・出来事の数 (種類ごと)・文の文字数。
- 同じ内容を Hub のイベント `conductor.wake` にも書き、Console の統計に1日の起こした回数と、回数 × 42 万の推定トークンを出す。
- 減ったかは、この記録を先に入れて今の起こし方で 3 日分の基準を取り、新しい送り出しへ替えた後の 3 日と比べる。比べるのは 1 日の起こした回数と、人間の発言から Conductor の返事までの秒数 (中央値)。

### 2.10 細部の決め

上の節で決めきれていなかった所と、書いた形から変えた所。

- **節を2つ足す**: Worker・PR に入らない要対応 (訂正・苦情、agenda の期限、デプロイ後のスモーク、gh の認証、使用量の上限) は「要対応」の節に、起動し直しは先頭の「起動し直し」の節に出す。動かない lease・Muse の応答エラー・報告なし・status の取得失敗は lease の出来事なので「Worker」に入れる。見出しの数も同じ名前で出す (`[qt-wake] #12 人間 2・Worker 1・要対応 1`)。
- **目印は文の連番**: 見出しの `[qt-wake] #連番` を目印にする。人間の発言の行は `(id) action ref 本文` で、添付は下に字下げして並べる。ターンの途中にツールの結果へ載せる文も同じ形で連番を振り、載せ直しのたびに新しい連番にする (どれが会話に残っても確かめられる)。返事 (qt_console_reply) を書いたら、その発言は目印を待たずに届いたとみなす (confirmByReply)。
- **起動し直しは集めない**: 起動し直しの出来事は集め時間も最短間隔も掛けずにすぐ送る。起動前に約束した確かめを、起動直後に拾わせるため。一覧の文は Worker の状態を引き終えてから作り、送り出しが遅れたら送る直前に作り直す。Worker へ送ったら状態の控えは作業中として無効化し、古い状態をブリーフと送り直しの確かめの正にしない。
- **二度起こさない鍵**: Worker の状態は `wstate:lease:状態` を鍵にし、別の状態へ変わったら同じ lease の鍵を忘れる (working → needs_input → working → needs_input は2回起こす)。起動し直した直後の最初の観測は、鍵が残っていれば起こさない。finished は報告の全文から作る見分けを鍵に含め、起こしの文に報告の状態と要約を載せ、送り直しの確かめも見分けで見る。新しい指示を送ると lease の段が進み、前の段の報告と、送る前に始めた古い観測は新しい報告として記録しない。送信・承認・拒否の時点で Hub にも working を記録し、済み・返事待ちのままにしない。成果物の URL が無い済み報告は、報告を done のまま `deliverable_missing` 付きで記録し、起こしとブリーフでは成果物待ちとして返事待ちと分ける。
- **目印を読めない環境**: 会話を読めない (`$.session.messages` が無い) ときは送りかけを持たず、送った時点で人間の発言を delivered にする。持つと次の起こしが止まったままになるため。
- **確かめ直し**: 種類は 2.8 節の表。まとめが作れない環境 (作業コピーが無い) では PR は確かめ直さない。起動し直す前に控えへ残した古い形 (`{ lease, state }`・`{ pr, state }`) は `worker-state`・`pr-state` として読む。
- **数え方**: 載せ直しは数えない (Conductor が文脈を読み直すのはターンの初めの1回)。Console の「今日の起こし」は `conductor.wake` のうち `route: "submit"` だけを、日本時間の 0 時から数える。`conductor.wake` は Console のイベントの一覧には出さない。
- **基準の取り方**: いまの起こし方には記録を先に入れず、会話の記録 (`~/.claude/projects` の Conductor のセッション) に入った `[qt-wake]` の数で前後を比べる。新旧どちらも Conductor の会話には `[qt-wake]` で始まる文として残るので、同じ数え方で比べられる (手順は docs/operations.md)。
- **毎回同じ説明**: 「確認してください」や訂正・苦情の扱い方は文から外し、CLAUDE.md の判断指針に置いた。
- **見回りを重ねない**: 前の見回りが終わるまで次の見回りを始めない (`skipWhileRunning`)。qt-muse は1回70〜80秒かかり1本ずつしか動けないので、重ねると status が順番待ちで積み上がり、Conductor の呼び出しが後ろで時間切れになる。
- **休んでいる Muse は送った後だけ引く**: 記録した状態が finished・needs_input の Muse の lease は、見回りが status を引かず、記録した動きで B9 を見る (resting-poll.ts)。Conductor か mod が送ったら、Worker が動いたのを見るまで毎回引く (送っても届かないことがあるので、1回引いて変わらなければやめる形にはしない)。Muse 以外のエージェントは休みから自分で動き出すことがあるので毎回引く。

## 3. 実装の置き場所

- `mods/conductor/src/wake-queue.ts`: 受け口 `enqueue`、送り出し `flushWake`、送りかけの確かめ `confirmWake`、ターンの途中の載せ `carryHumanForToolContext`、予約 `armFlush`。控えは `~/.local/share/quartetto/wake-queue.json`、記録は `wake.log` と Hub の `conductor.wake`。
- 出来事を見つける側: `wake.ts` (見回りと起動し直し)、`console-wait.ts` (待ち受けと pick)、`console-deliver.ts` (ツールの後)、`deploy-smoke.ts`。
- 送り出しの契機: 人間の発言の 5 秒後と要対応の集め時間の終わり (`armFlush`)、見回りの各回、`turn.complete`。文脈の圧縮 (`session.compact`) の後は、次の起こしでまとめを全部出す。
- まとめ: `brief.ts` の `briefItems` (項目) と `briefLines` (差分)。
- 送り出しの前の確かめ直し: `mods/conductor/src/wake-recheck.ts`。種類ごとの確かめを `registerRecheck(check, fn)` で登録し、`flushWake` が `recheckVerdicts` → `applyRecheck` で通す。新しい種類の項目は、ここに確かめを1件登録し、見つける側で `recheck` を付ける。

## GitHub の API の上限

GitHub の API は1時間5000回の上限があり、使い切ると `gh auth status` が「The token … is invalid」と出し、`gh api` は HTTP 403 (rate limit の文) か 429 を返す。トークンは生きているので、認証切れや「コミットが無い」と決めない。実装は `adapters/gh-rate-limit.ts`。

- **見分け**: 失敗の文が HTTP 429、または HTTP 403 かつ rate limit・abuse detection の語を含めば上限とする。権限の 403 や 404 は上限にしない。戻る時刻は `gh api rate_limit` の `resources.core.reset` (この呼び出しは上限に数えられない)。読めなければ 5 分先とする。
- **認証の見回り** (host-sweep): `gh auth status` が失敗したら同じシェルの中で `gh api rate_limit` を引き、remaining=0 なら `GH_LIMIT <reset>` を返す。その Mac は認証切れにも入れ直しの対象にもせず、`ghRateLimitedUntil` (最も遅い戻る時刻) を返す。`GH_NG` (上限でない失敗) は今までどおり B11。
- **報告の確かめ** (EX-05、verify.ts): GitHub の読み取りが上限なら、`needs_input` (見つかりません・確認できませんでした) にせず `working` を返して確かめを延ばし、戻る時刻を `state.ghRateLimitUntil` に控える。控えが残る間は GitHub を叩かず、戻ってから次の status で確かめ直す。本当に無いコミット・PR は今までどおり needs_input。
- **報告の受け取りの CI 関門** (EX-05 の続き、report-ci.ts): CI verify を使うプロジェクトで済みの報告にコミットがあるときは、`qt_exec_status` と見回りの status が `finished` を返す前に、push の関門と同じ `runCiVerify` でそのコミット（報告のブランチの先頭が報告のコミットを含むならその先頭）の CI を始め、Hub の記録を見る。pending は `working`（note に待っている sha）、failed は落ちた job の名前と出力の末尾（`gh run view --log-failed` から job ごとに30行まで）つきの `needs_input`、passed は今までどおり `finished` である。同じ sha は1回だけ始め、結果は sha ごとに覚える。始められない・読めないときは受け取りを止めず、`finished` に「CI を確かめられなかった：理由」を添える。差し戻しは Conductor が決め、mod は Worker に自動で送らない（docs/design/ci-verify.md）。
- **知らせ**: 見回りか報告の確かめが上限に当たったら、戻る時刻を添えて1件だけお知らせにする (`gh-rate-limit:戻る時刻`。起こさず次の起こしに添える)。同じ戻る時刻では二度出さない。
- **qt-muse の時間切れ**: Conductor の send・status・close を含む qt-muse の1回の呼び出しは、ロック待ちの上限 (lock.ts の120秒) と1回分の上限 (90秒、実測71〜80秒) の和 (210秒) まで待つ (`QT_MUSE_TIMEOUT_MS`)。見回りは重ねず (`skipWhileRunning`)、休んでいる Muse も引かないので、Conductor の呼び出しが待つ相手は多くても見回りの1本分になる。ロックに優先順位は付けない。

## 見回りの構成

`wake.ts` の monitors が見回りの順序を決める。各監視は WakeContext の同じ時刻と通知先を使う。enabled が偽のときは間隔の起点を進めない。複数の監視が同じ問い合わせを使う場合は対象ごとの期限を due で調べ、結果を共有する。Hub の出来事、PR、タスク、Worker、未処理の発言、台の状態、使用量の順に読み、最後にまとめて通知する。

Worker の観測は wake-workers、停滞は wake-stall、成果物の検収は wake-reports、前回との差分と通知は wake-worker-state が担当する。セッション開始時の復元は wake-resume が同じ検収と差分判定を使う。

### Worker の報告と追加入力

手動の状態確認と定期監視は `observeWorker` を通す。状態を読み始めた時刻と指示の世代を記録し、照会後、CI の確認後、ブランチや成果物の登録前に古い応答を除く。追加入力の直後に残っている前の報告は、同じ内容を再度受け取らない。手動で読んだ報告はその場で記録し、定期監視の記録は監視側が行う。

### 起床キュー

`wake-pending.ts` が重複排除と優先順位を決め、`wake-storage.ts` が保存と復元を受け持つ。通知文は `wake-message.ts`、受領確認と再配信は `wake-delivery.ts` に置く。送信の多重実行を防ぐため、タイマーと送信開始は `wake-queue.ts` に集約する。

### 確認事項の再通知

Console からのリマインドは対象の `due_at` を更新する。Conductor は定期確認で期限に達した項目を取得し、ID と期限の組み合わせごとに通知する。配信前に未完了かつ期限が同じことを確認し、削除・延期・解除した項目の古い通知を破棄する。期限による通知と、未処理の依頼やルール候補の通常の確認は独立している。
