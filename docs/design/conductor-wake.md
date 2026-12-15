# Conductor の通知と起動

Console の発言は数秒で届ける。定期監視の報告はまとめ、判断が必要なときに会話を起こす。Conductor が停止中も監視と Console への自動応答は続く。

## 1. 常駐処理と会話の境界

- `quartetto-monitor` が Hub のイベント、Worker、PR、使用量と Console の未処理の発言を確認する。定期監視は 120 秒ごと、使用量の測定時刻は毎分確認する。Console は WebSocket の通知と定期確認を併用する。
- Hub は [監視と通知の保存](conductor-inbox.md) を受け持つ。監視の進み具合と各通知を同時に確定する。Worker の起動と状態更新は [Runner](worker-starts.md) が担う。
- セッションは Hub の未配信通知を受信する。会話の状況から配信時刻を決め、会話への到達を確認して受領を知らせる。セッションが動いているときだけ会話の稼働状態を更新する。

### 監視する出来事

| # | 理由 | 鍵 |
|---|---|---|
| B1 | Hub のイベント `worker.status` が needs_input / usage_limited / finished / failed | `worker:lease:state:seq` |
| B2 | task の付いた PR が ci_failing / changes_requested / approved / merged / closed | `pr:ref:to:seq` |
| B2' | task の付いた PR の CI が通った (Hub の `pr.ci`。レビューの無いリポジトリではこれがマージ可の合図で、PR の状態は open のまま変わらない) | `pr:ref:ci_passed:seq` |
| B3 | `project.repo_changed` | `repo_changed:seq` |
| B9 | 開いている lease の Worker 側の中身 (状態・status の last_activity_at・Muse のスレッドの最後の発言・報告) が10分変わらない。状態・エージェントを問わず同じ決まりで見る (lease-motion.ts)。Conductor や監視プロセスが送ったこと (文・承認・拒否・止める) は動きに数えない。作業中の Muse だけは、5分変わらなければ先に監視プロセスが作業を止めずに急かし、その後も5分動かなければ起こす。急かしで作業は止めない (長いコマンドの最中を止めた 2026-12-12 の誤りのため)。スレッドと照合できた未完了の活動項目がある間、停止ボタンか panel の作業中表示が見える間、信号が読めず作業中か判定できない間は、30分まで急かさずに待つ (ツール実行中は停止ボタン自体が出ず、panel は「リンク済み」のままになる)。活動項目の照合は、送った時刻の一致に加え、会話側の跡か、項目・詳細に出る lease・task・作業ブランチ・作業場所の固有文字列を裏付けとする。裏付けが無ければ活動項目の文を経過に出さず `panel_state: unknown` とし、unknown 自体は止まりの判定を早めも遅らせもしない (会話の変化と `last_activity_at` だけで数える)。スレッドの経過の最後の行がコマンドの実行中 (「〜を実行しています」「〜は実行中です」) を示す間は、20分待ってからコマンドを止めずに急かす。Muse はその文をコマンドの区切りで読み (qt-muse は届いたかを後の見回りで照らす)、急かしても5分動かなければ起こして、止めるかは Conductor が決める。急かしの記録 (`lease.watch` の nudge) には、実行中のコマンドの頭を残す。同じ lease を30分のうちに2回急かしたら、同じ待ち方の繰り返しなので、2回目の急かしと一緒に起こしてやり方を指示し直させる (`nudge-repeated:lease:時刻`)。起こしの文には lease・エージェント・状態・送った後も変化が無いか・急かしたか・最後の発言・タスクの題を添え、最新の発言を読んで答え・次の指示・閉じを決めさせる。その状態の起こしが Conductor に届いて処理中なら止まりにせず、ターンが終わってから10分を数え直す (処理中でも30分で起こす)。動かないままなら1時間おきに起こし直す。タスクが人間の答えを待つ (waiting_on: human) 間は出さない。閉じた lease は active の一覧から消えるので出ない | `still:lease:動かなくなった時刻:回` |
| 担当待ち | プライマリの同時実行数などで待つタスクは、条件と ID を保存し、見回りで候補が空いたら再試行を促す。再起動後も待機を引き継ぐ。取り消し・保留・他の担当の着手後は知らせない | `primary-ready:task:since` |
| B10 | タスクが中断 (interrupted) のまま残っている。続けるか取り消すかを Conductor が決める | `task-interrupted:task:updated_at` |
| B17 | デプロイ待ち (deploy_waiting) のタスクが残っている。見回りで手元の `deployed.json` と Hub のデプロイの記録を同期してから、題と面で1件にまとめて出す。同じ顔ぶれでは2時間おきに出し直す | `tasks-deploy-waiting:task:面の並び:2時間の区切り` |
| B11 | Hub が追う PR のいまのコミットで、CI の結果が無いまま1時間を過ぎた (30分おきに洗う)。Conductor が CI を走らせる。GitHub Actions の workflow が無いリポジトリの PR は出さない (workflow の有無はリポジトリごとに1日1回だけ GitHub に問う) | `ci-missing:ref:head_sha` |
| B12 | タスクに結びつかない (task_id が無い) open な PR が、7日以上動いていない (1日1回、B11 と同じ `/v1/prs?state=open` の1回の問い合わせで洗い、1件にまとめて PR の番号・題・最後に動いた日を出す)。Conductor がタスクにして続けるか、閉じるかを決める | `prs-orphan:refs` |
| B14 | Hub が追う PR の CI が決まらないまま15分動かず、GitHub の check run が queued のまま走り出さない (in_progress が1つでもあれば出さない)。Hub の記録で絞った PR だけ、5分おきに `gh api repos/{repo}/commits/{sha}/check-runs` で確かめる | `ci-queued:ref:待っている check` |
| B14b | Hub に status: active で登録された各リポジトリの GitHub Actions の workflow run が、作られてから15分以上 queued / pending / waiting / requested のまま走り出さない (main の push や check run がまだ無い pending も拾う)。起こしの文にリポジトリ・ブランチ・ワークフロー名・run id・待ち始めを並べ、同じブランチ・ワークフローの古い待ちと、Hub で open でない PR のブランチの待ちは「取り消しの候補」に分ける (監視プロセスは取り消さない)。B14 で出した PR と重なる待ちは重ねない。**問い合わせ: 10分おきに、リポジトリごとに `gh api repos/{repo}/actions/runs?status={queued,pending,waiting,requested}&per_page=50` の4回。active が N 件なら 4N×6 = 24N 回/時 (N=10 で 240 回/時、上限 5000 の約5%)** | `workflow-queued:repo:run id:状態の並び` |
| B15 | `operations.runner_owners` で監視対象に設定した self-hosted ランナーが offline (30分おきに `gh api orgs/{org}/actions/runners`。組織の一覧が取れない owner は Hub が追うそのリポジトリの runners で見る)。待っている PR (B14 で見つけたもの) を1件にまとめて添える | `runner-offline:名前の並び` |
| B16 | ホストのうち ssh_host のある enabled なもの (自ホストと enabled: false は見ない) へ、10分おきに `ssh -o ConnectTimeout=5 host true` を投げ (host-alive.ts)、3回続けて届かない (約30分)。届かない間は1回だけ「要対応」に出し、最後に届いた時刻と、電源・ログオン・Windows Update の再起動を疑う旨を添える。届いたら「お知らせ」に戻ったと1行出し、数え直す | `host-down:host:最後に届いた時刻` / `host-up:host:時刻` |
| B13 | Worker の付いていない未着手 (open) のタスクが、何も待たずに2時間 (人間の答えから作ったものは30分) 放っておかれた (30分おきに洗い、1件にまとめて出す)。Conductor が空いているエージェントとホストの組へ配るか取り消す | `tasks-unstarted:ids` |
| B4 | アダプターの status が注意の状態へ変わった (needs_input・failed は 2 回続けて確認)。1行には needs_input の問いと failed の理由を添える。claude-local・claude-cloud は、済みのセッションの get_session がホストに届かないこと (`last_init_error.error_kind: computer_unreachable`、claude-local は `connection_status: disconnected` も) を示し、最後の応答に qt-report が無ければ、本文が読めない (needs_input) ではなく failed にし、理由に「ホスト <host> に届かず Worker が消えた。マシン・WSL の起動を確かめ、作業フォルダの変更を引き継いで付け直す」を入れる。Worker には催促しない | `worker:lease:state:poll:n` |
| B5 | status の取得が 2 回続けて失敗 (同じ失敗は 30 分黙る) | `status-fail:lease:時刻` |
| B6 | Muse の応答エラーが 3 回続いた (2 回までは Runner が続きを頼む) | `worker:lease:museerror` |
| B7 | 報告の無いまま、やり直しの上限 2 回に達した | `worker:lease:noreport` |
| B9 | 人間の訂正・苦情 (rule_candidate) | `rule:id` |
| B10 | agenda の期限 / pool の停止明け | `agenda:id` / `pool:id:until` |
| B11 | gh の認証が切れて自動で直せない (API の上限は含めない。下の「GitHub の API の上限」) | `gh-auth:host:日付` |
| B12 | 使用量の水準が変わった (最短間隔の例外)。各枠を並行して測り、同じ枠の実行中はその枠だけを見送る。結果ごとに通知キューに登録する | `usage:pool:level:窓` |

## 2. 配信

### 2.1 分類


| 種類 | 出来事 | 扱い |
|---|---|---|
| 人間 | Console の発言・決定・完了にする | すぐ起こす (集め時間 5 秒) |
| 要対応 | Worker の needs_input / finished / failed / usage_limited、task の付いた PR の ci_failing / changes_requested / approved / merged / closed と CI の通過、Muse の応答エラー・報告なしの上限 (B6・B7)、status の取得失敗 (B5)、動かない lease と中断のタスク (B9・B10。Console には「止まっている」を出さず、Conductor が拾って動かす)、rule_candidate、agenda の期限、デプロイ後のスモークの失敗、gh の認証が直せない、Claude の使用量が上限に達した・明けた、起動し直し | 起こす (集め時間 30 秒、最短 5 分) |
| お知らせ | Worker の working / idle への変化、task の無い PR、repo_changed、pool の停止明け、使用量の上限以外の水準の変化、監視プロセスが自動で処理したこと (続きを頼んだ・急かした・常駐を片付けた・gh を直した)、GitHub の API の上限に当たったこと | 起こさない。次の起こしに添える |

Conductor のターンの文と qt_console_reply が人間に判断を求める言い回し（「よければ言ってください」「どうしますか」「ご判断ください」など。「」と `` の中は除く）を含むと、禁じ語の仕組み（`forbidden-words.ts`）が qt_console_reply を断り、ターンの文を1回だけ差し戻して、判断は qt_agenda_add の kind question_to_human のカードで出すよう案内する。それ以外の言い回し（「言っていただければ」「あなたの返事を待っている」「お返事をお待ちしています」など、二人称や敬語で人間に答えを求めるもの）は、Hub に開いた判断のカード（question_to_human）が1枚も無ければ、ターンの終わりに要対応として積む（`text-ask.ts`）。「返事を待っています」だけでは数えない（Muse の返事を待つ文もある）。人の手の作業を頼む・待つ言い回し（「〜が出ているかを見てください」「確かめていただくのを待っています」「一言ください」など）は、開いた判断のカードも人間待ち（waiting_on: human）のタスクも無ければ同じく積む。判断は判断のカード、作業は人間待ちのタスクだけで出すので、次の起こしで出し直させる。

ターンの終わりに、動いている lease・開いた判断のカード・人間待ちのタスクがどれも無ければ、1回だけ要対応として積んで差し戻す（`idle-stop.ts`）。おすすめのある決めはその案で Worker を動かし、人間に選んでもらうものは判断のカードを出させる。同じ止まりの2回目以降は通し、人間の新しい発言が来るか3つのどれかが1つでも出たら再び差し戻せるようにする。差し戻しと通しは Hub の出来事（`conductor.idle_stop_bounced`・`conductor.idle_stop_passed`）に残す。Hub に読めないときは差し戻さずに通す。

repo_changed と pool の停止明けは、Conductor がその場ですることが無い (未デプロイはいまの状態に出る、止まった Worker は status で起こす) ので、お知らせにする。

### 2.2 Console からの操作

「現状確認」は監視プロセスが Runner の状態を読み、対象の発言に返信する。会話にはお知らせとして載せる。「止める」は対象の Worker を中断し、結果を発言への返信と会話の両方に載せる。中断中も担当は維持し、追加指示で続行できる。

### 2.3 セッションの役割

`session-bridge.ts` は WebSocket を受け、切断中も 30 秒ごとに Hub に問い合わせる。会話の起動時と配信担当の期限切れ後は未配信の全ページをローカルの記録と照合する。他の端末で確認済みの通知を再送しないため、照合前は起こさない。通知の連番は Hub が発行する。会話に送る 1 本の文に複数の連番を含められる。

### 2.4 まとめて1回で渡す (要件 3)

- 人間の発言が来たら 5 秒待ってから送る (最初の発言から数える。伸ばさない)。その間の発言と、キューにある要対応・お知らせをすべて同じ1回に入れる。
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

- 前に送ったまとめをキューに残し、変わった項目だけを `前 → 後` で出す。何も変わらなければ節ごと出さない。
- 項目: Worker ごとの状態 (経過時間は状態が変わったときだけ)、判断待ちの数、要対応の PR、未デプロイ、mod の古さ。
- 「最後の動き n 分前」は動かない lease の出来事 (B9) にだけ書き、まとめには載せない。
- 全部を出すのは、起動し直しの起こしと、文脈の圧縮の後の最初の起こしだけ。
- まとめは `flush()` で1回だけ作り、30 秒だけ使い回す (gh・git を毎回呼ばない)。

### 2.7 Conductor が動けないとき (要件 6)

| 様子 | 人間の発言 | 要対応・お知らせ |
|---|---|---|
| ターンの途中 (`conductorWorking` で、ターンの開始から30分以内) | 次のツールの結果の context に載せる (秒で届く)。目印が会話に出たらキューから消す | キューに残す。`turn.complete` で `flush()` する |
| 待機中 | 5 秒集めて `prompt.submit` を1回 | 集め時間と最短間隔を守って `prompt.submit` を1回 |
| 使用量の上限 | 送らない (Console は上限の知らせを出し済み)。キューに残す | キューに残す |
| 上限が明けた | キューの全部を1回で送る (見出しに「上限の間にたまった分」) | 同じ |
| 人間がアプリで止めた | `asUser` で送る (FIX-69 と同じ) | 送らず、次の人間の発言に添える |

### 2.8 古い起こしをためない (要件 7)

- **送りかけは1つだけ**: 送った起こしの目印 (`[qt-wake] #連番`) が会話に出るまで、次の `prompt.submit` をしない。その間の出来事はキューに入り、次の1回にまとまる。目印が 60 秒出なければ同じ連番で送り直す (最大 5 回、超えたら Hub に失敗を記録)。
- **送る前に確かめ直す**: `flush()` の直前に、キューの要対応・お知らせがまだ成り立つかを見る。出来事は見つけたときに確かめの種類と相手 (`recheck: { check, refs, state }`) を持ち、確かめは種類ごとに登録した関数が、同じ種類の項目をまとめて1回で見る。判定は「そのまま出す」「お知らせへ落とす」「出さない」の3つ。

  | 種類 | 項目 | 確かめ | 成り立たないとき |
  |---|---|---|---|
  | `worker-state` | Worker の状態の変化 | 見回りのキャッシュの状態がまだそれか | お知らせへ落とす |
  | `pr-state` | task の付いた PR の状態 | いまの状態のまとめの「対応の要る PR」にまだあるか | お知らせへ落とす |
  | `task-status` | 中断のタスク・未着手のタスク | Hub の `GET /v1/tasks?status=…` (状態ごとに1回) にまだあるか。未着手はまとめた中の1件でも残っていれば残す | 出さない |
  | `lease-still` | 動かない lease (B9) | 見回りが残した動きの起点が、キューに入れたときのままか。変わっていなければ `lease-open` と同じく開いているか | 出さない |
  | `lease-open` | lease に結びつく項目 (Muse の応答エラー・報告なし、status の取得失敗、Runner が急かした・続きを頼んだ・報告のやり直しを求めた) | Hub の `GET /v1/leases?status=active` (1回) にまだあるか | 出さない |
  | `agenda-open` | 期限の来た agenda・agenda に結びつく未処理の依頼 | Hub の `GET /v1/agenda?status=open` (1回) にまだあるか | 出さない |
  | `process` | Unity の膨らみ | その Mac で `ps -o pid= -p …` (Mac ごとに1回) にまだあるか | 出さない |

  Hub の問い合わせは `tasks_status`・`leases_active` の索引で引き、読むのはその状態の行だけ。確かめが読めなかった (Hub・ssh の失敗) 種類は落とさずに出す。確かめている間に控えへ入った項目は、確かめずにそのまま残す。
- **お知らせは古くなったら数だけ**: 2 時間より前のお知らせは本文を出さず `ほか n 件` にする。

### 2.9 起こした回数を数える (要件 8)

- `flush()` のたびに `~/.local/share/quartetto/wake.log` に1行 (JSON) 足す: 時刻・連番・契機 (人間 / 要対応 / 上限明け / 起動)・経路 (submit / context)・出来事の数 (種類ごと)・文の文字数。
- 同じ内容を Hub のイベント `conductor.wake` にも書き、Console の統計に1日の起こした回数と、回数 × 42 万の推定トークンを出す。
- 減ったかは、この記録を先に入れて今の起こし方で 3 日分の基準を取り、新しい送り出しへ替えた後の 3 日と比べる。比べるのは 1 日の起こした回数と、人間の発言から Conductor の返事までの秒数 (中央値)。

## 3. 実装の置き場所

- `mods/conductor/monitor` が監視と Console の受付を実行する。常駐処理は会話を起動する機能を持たない。
- `apps/hub/src/conductor-monitor.ts` と `conductor-inbox.ts` が監視の進み具合、通知、配信担当を D1 で管理する。
- `mods/conductor/src/session-inbox.ts` が配信を準備し、`inbox-receipts.ts` が未送信の受領確認を再送する。`wake-storage.ts` は会話の連番、送信中の文、確認待ちの通知を実行環境にも記録する。
- `wake-recheck.ts` が配信時に状態を再確認し、`wake-queue.ts` が送信を調整する。

## GitHub の API の上限

GitHub の API は1時間5000回の上限があり、使い切ると `gh auth status` が「The token … is invalid」と出し、`gh api` は HTTP 403 (rate limit の文) か 429 を返す。トークンは生きているので、認証切れや「コミットが無い」と決めない。実装は `adapters/gh-rate-limit.ts`。

- **見分け**: 失敗の文が HTTP 429、または HTTP 403 かつ rate limit・abuse detection の語を含めば上限とする。権限の 403 や 404 は上限にしない。戻る時刻は `gh api rate_limit` の `resources.core.reset` (この呼び出しは上限に数えられない)。読めなければ 5 分先とする。
- **認証の見回り** (host-sweep): `gh auth status` が失敗したら同じシェルの中で `gh api rate_limit` を引き、remaining=0 なら `GH_LIMIT <reset>` を返す。その Mac は認証切れにも入れ直しの対象にもせず、`ghRateLimitedUntil` (最も遅い戻る時刻) を返す。`GH_NG` (上限でない失敗) は今までどおり B11。
- **報告の確かめ** (EX-05、verify.ts): GitHub の読み取りが上限なら、`needs_input` (見つかりません・確認できませんでした) にせず `working` を返して確かめを延ばし、戻る時刻を `state.ghRateLimitUntil` に控える。控えが残る間は GitHub を叩かず、戻ってから次の status で確かめ直す。本当に無いコミット・PR は今までどおり needs_input。
- **報告の受け取りの CI 関門** (EX-05 の続き、report-ci.ts): CI verify を使うプロジェクトで済みの報告にコミットがあるときは、`qt_exec_status` と見回りの status が `finished` を返す前に、push の関門と同じ `runCiVerify` でそのコミット（報告のブランチの先頭が報告のコミットを含むならその先頭）の CI を始め、Hub の記録を見る。pending は `working`（note に待っている sha）、failed は落ちた job の名前と出力の末尾（`gh run view --log-failed` から job ごとに30行まで）つきの `needs_input`、passed は今までどおり `finished` である。同じ sha は1回だけ始め、結果は sha ごとに覚える。始められない・読めないときは受け取りを止めず、`finished` に「CI を確かめられなかった：理由」を添える。差し戻しは Conductor が決め、Runner は Worker に自動で送らない（docs/design/ci-verify.md）。
- **知らせ**: 見回りか報告の確かめが上限に当たったら、戻る時刻を添えて1件だけお知らせにする (`gh-rate-limit:戻る時刻`。起こさず次の起こしに添える)。同じ戻る時刻では二度出さない。
- **qt-muse の時間切れ**: Conductor の send・status・close を含む qt-muse の1回の呼び出しは、ロック待ちの上限 (lock.ts の120秒) と1回分の上限 (90秒、実測71〜80秒) の和 (210秒) まで待つ (`QT_MUSE_TIMEOUT_MS`)。見回りは監視プロセスが順に実行し、休んでいる Muse も引かないので、Conductor の呼び出しが待つ相手は多くても見回りの1本分になる。ロックに優先順位は付けない。

## 見回りの構成

`wake.ts` の monitors が見回りの順序を決める。起動位置は Hub で管理し、セッションの開始時にカーソルを進めない。見回りから会話へ直接通知する経路は持たない。各監視は WakeContext の同じ時刻と通知先を使う。enabled が偽のときは間隔の起点を進めない。複数の監視が同じ問い合わせを使う場合は対象ごとの期限を due で調べ、結果を共有する。Hub の出来事、PR、タスク、Worker、未処理の発言、台の状態、使用量の順に読み、最後にまとめて通知する。

Worker の観測は wake-workers、停滞は wake-stall、成果物の検収は wake-reports、前回との差分と通知は wake-worker-state が担当する。セッション開始時の復元は wake-resume が同じ検収と差分判定を使う。

### Worker の報告と追加入力

手動の状態確認と定期監視は `observeWorker` を通す。状態を読み始めた時刻と指示の世代を記録し、照会後、CI の確認後、ブランチや成果物の登録前に古い応答を除く。追加入力の直後に残っている前の報告は、同じ内容を再度受け取らない。手動で読んだ報告はその場で記録し、定期監視の記録は監視側が行う。

### 起床キュー

`wake-pending.ts` が重複排除と優先順位を決め、`wake-storage.ts` が保存と復元を受け持つ。通知文は `wake-message.ts`、受領確認と再配信は `wake-delivery.ts` に置く。送信の多重実行を防ぐため、タイマーと送信開始は `wake-queue.ts` に集約する。

### 確認事項の再通知

Console からのリマインドは対象の `due_at` を更新する。監視プロセスは定期確認で期限に達した項目を取得し、ID と期限の組み合わせごとに通知する。配信前に未完了かつ期限が同じことを確認し、削除・延期・解除した項目の古い通知を破棄する。期限による通知と、未処理の依頼やルール候補の通常の確認は独立している。
