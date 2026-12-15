# Worker の準備と後片付け

Worker を始める前の準備と、閉じる・止める・起動に失敗したときの後片付けを、段（LifecycleStep）の単位で足せるようにする。エージェントや対象に固有の処理（Unity の枠、Unity などの一体プロセス、Muse のサブチャット）は段を1件書いて並べるだけで効き、`exec-tools.ts` とアダプターは中身の種類を知らない。

## 1. 段の形

`mods/conductor/src/lifecycle.ts`:

```ts
interface LifecycleStep {
  name: string;
  appliesTo(lease, phase?): boolean;                // どの lease に当てるか (エージェントの種類など)。phase は prepare / closeCheck / cleanup
  refuseCode?: string;                              // 断ったときの code
  prepare?(caps, lease, env): Promise<string | null | { external_ref?, note?, brief? }>; // 始める前。理由を返すと始めない
  brief?(caps, lease, env): Promise<{ brief?, note? } | null>; // 指示書に足す文。始めるときも使い回しで渡すときも走る
  closeCheck?(caps, lease, env): Promise<string | null>; // 閉じる前。理由を返すと閉じない (env.hubUrl で Hub を引ける)
  cleanup?(caps, lease, reason): Promise<string | null>; // 後片付け。したことを1行で返す
}
```

`brief` はエージェントの準備ではなく指示書の中身なので、`prepare` と分ける。`qt_exec_start` では準備が通った後に、`qt_exec_assign` では新しいタスクを読んだ文脈で走り、返した `brief` は指示書の末尾に、`note` は結果の `prepare` に入る。断らず、投げたら読めなかったことを `note` に残して Worker を始める（載せられなかったことを Conductor が結果で知り、自分で書き足せる）。

`reason` は `closed`（閉じた）・`cancelled`（止めた）・`start_failed`（起動に失敗した）のどれか。段はどの口を持ってもよく、持たない口は飛ばす。

`prepare` が `{ external_ref, note, brief }` を返すと断らない。`external_ref` は lease の `external_ref` へ浅くマージし、`note` は `qt_exec_start` の結果の `prepare`（`{step, note}` の並び。断ったときと起動に失敗したときも出す）に、`brief` は指示書の末尾に入れる。後の段とアダプターの `start` は同じ lease から読み、`qt_exec_start` は start の結果と一緒に Hub へ残すので、閉じるときの片付けも読める（`served-folder` の `prepared_workdir`）。`appliesTo` は口ごとに当て先を変えたいときだけ `phase` を見る（用意したものがある lease だけを片付ける、など）。

## 2. 走らせ方

| 場面 | 順序 |
|---|---|
| `qt_exec_start` | 段の `prepare` を登録順に走らせる → 段の `brief` を登録順に → アダプターの `start` |
| `qt_exec_assign` | 段の `brief` を登録順に（新しいタスクで） → アダプターの `assign` |
| 準備で断られた | そこまでに準備した段だけを逆順に `cleanup` → lease を返す（code は段の `refuseCode`） |
| `start` が失敗した | 当てはまる段をすべて逆順に `cleanup`（`start_failed`）→ lease を返す |
| `qt_exec_close` | 段の `closeCheck` → 段の `cleanup` を逆順に → アダプターの `close` → lease を返す |
| `qt_exec_cancel` | アダプターの `cancel` → 段の `cleanup` を逆順に → lease を返す |

決めたことと理由:

- **片付けは逆順。** 後から準備したものほど、先に準備したものに頼っている。
- **1つの段の失敗で残りを止めない。** 結果は段ごとに `{step, ok, note}` で exec の結果の `cleanup` に入れ、Conductor が読む。失敗を握りつぶさず、閉じること自体は止めない。
- **準備が投げたら断ったものとする。** 確かめられないまま始めない。読めないだけで通したい段（Unity の枠）は、段の中で握って `null` を返す。
- **閉じる前の確かめが投げたら閉じない。** 片付けは戻せない。
- **close は確かめ → 周りの片付け → アダプター。** claude-local のアダプターの `close` は作業フォルダを base に戻す。その前に Unity を閉じ、開いたままのエディターにブランチの切り替えを読ませない。close は終わった Worker に使うので、周りを先に片付けても Worker は動かない。
- **cancel はアダプター → 周りの片付け。** 動いている Worker を先に止める。周りを先に片付けると、Worker が Unity を開き直しうる。
- **取り消されたタスクの lease は見回りが閉じる**（docs/design/task-state.md 7節）。
- **返却済みの lease には送らない。** `qt_exec_send` は lease の `status` が `released` なら、アダプターを呼ばずに `lease_released` のエラーを返す。文に閉じた時刻（`released_at`）・理由（`release_reason`）と、「同じタスクに Worker を付け直すなら `qt_exec_start`（同じ Mac・同じプロジェクトの Worker が生きていれば `qt_exec_assign`）」を入れる。`ok: true` を返すと差し戻しが届いたように見え、誰も気づかないまま止まる。`qt_exec_status` は報告をそのまま返し（`state` は報告のまま）、別の項目 `lease_released: true`・`released_at`・`release_reason`・`lease_closed_note` で閉じていることを示す。
- **「止める」（Console の stop）は段にしない。** lease を閉じずに Worker の今の動きだけを止め（アダプターの `interrupt`）、lease の状態も周りのもの（Unity、サブチャット）も変えないので、準備・後片付けの段の外に置く（`mods/conductor/src/console-stop.ts`）。止めた後は同じセッションへ `qt_exec_send` で続きを送る。閉じるのは `qt_exec_cancel` / `qt_exec_close` のまま。
- **使い回し（`qt_exec_assign`）では片付けない。** Worker と一体のもの（Unity、サブチャット）は Worker を使い続ける間は残す（docs/design/worker-reuse.md）。

## 3. 組み込みの段

`mods/conductor/src/lifecycle-steps.ts` の `LIFECYCLE_STEPS` は共通の手順と、`adapters/registry.ts` の `steps` に登録された担当別の手順を順番に実行する。同じセッションの後処理を複数の起動方式で共有するときは、同一のオブジェクトを登録する。片付けは逆順に進み、プロセスとセッションを閉じてから作業コピーを消す。

| 段 | 当てる lease | 口 | 中身 |
|---|---|---|---|
| `workload-budget` | Mac の作業フォルダまたは CLI | prepare | `@quartetto/core/pure/workloads` の基準で判定し、予算不足なら lease を返す。台を読めなければ通す。Console は lease の `external_ref.workload_check` から当時の判定と根拠を表示する |
| `served-folder` | 台のフォルダで動くもの（片付けは別の clone を用意した lease だけ） | prepare・cleanup | プロジェクトのフォルダを Remote Control（Claude アプリ・端末の `claude remote-control`）が使っていれば、`~/.local/share/quartetto/workdirs/<repo>-<lease の ID>` に別の clone を用意し、`prepared_workdir` としてアダプターへ渡す（6節）。片付けで消す。書きかけか未 push のコミットがあれば消さずに `ok: false` |
| `organizer` | 整理役の lease（タスクの `data.organizer` か lease の控えの印） | prepare・cleanup | 台に整理役用の別の clone を用意し、整理役のトークンを発行して状態フォルダに権限 600 のファイルで置く（互換 API は `~/.local/share/quartetto/organizer-token-<タスクの ID>`、Codex は権限 700 の `~/.local/share/quartetto/organizer-tokens/<タスクの ID>/` の中の `token`）。片付けで必ずトークンを取り消し、ファイルと clone を消す（docs/design/memory-review.md） |
| `leftover-work` | 台のフォルダで動くもの | prepare | 作業フォルダ（`served-folder` が用意した clone ならそれ）に未コミットの変更があるとき、同じタスクの前の lease が残したものだけをパッチに写して作業フォルダを戻す（7節）。それ以外は触らずに断る（`needs_input`） |
| `worker-plugin` | `workerPlugin` が有効（claude-local・claude-api） | prepare | ホストに `quartetto-worker` の置き場を用意し（無ければ置く）、`--plugin-dir` でその Worker の claude だけに読み込ませる。user スコープには入れない。失敗しても断らない（8節） |
| `symptom-acceptance` | タスクのある lease すべて | closeCheck | タスクに取り下げていない症状があり、その Worker が済みを報告したのに、最後の報告の後の受け取り（`task.accepted`）が無ければ閉じない（`needs_acceptance`、task-state.md 2.2） |
| `research-follow-up` | work_kind research で始めた lease（lease の `external_ref.work_kind`） | closeCheck | タスクに doc の成果物があるのに、`data.research_follow_up` に取り入れる実装のタスク（`impl_task_id`。その notes にレポートのリンクがあること）も取り入れない理由（`no_adopt_reason`）も無ければ閉じない（`needs_follow_up`） |
| `unpushed-work` | 台のフォルダで動くもの | closeCheck | 未コミットの変更か未 push のコミットがあれば閉じない（`needs_input`、9.3） |
| `claude-session` | claude-local・claude-cloud | cleanup | lease のセッション（claude-local の Remote Control の Worker、claude-cloud のクラウドのセッション）を `archive_session` でアーカイブする。セッションの無い lease（起動に失敗した）は何もしない |
| `muse-thread` | muse | cleanup | lease のサブチャットを `qt-muse archive` でアーカイブし、Muse の一覧から外す |
| `muse-unity` | muse | cleanup | Muse が qt-muse の Mac（ホストの `ssh_host`、既定は Conductor の台）の本クローンで uloop から開いた Unity を閉じる。同じプロジェクトでほかの lease が動いているときと、人間が30分以内に Unity を前面にして操作したときは閉じない |
| `companion-processes` | 台のフォルダで動くもの | cleanup | 作業フォルダの一体プロセス（uloop の Unity、開発用サーバー、iOS シミュレーター）を止める（docs/design/worker-reuse.md の4節） |
| `muse-thread-words` | タスクの `data.from_muse_thread` があるもの（エージェントの種類によらない） | brief | 引き継ぎ元の Muse のスレッドを `qt-muse history` で全件読み、人間の発言だけを原文のまま古い順に「人間の言葉」の節として指示書に載せる。16,000 字を超えたら古い発言から省き、省いた件数を書く。773 件のスレッドを読むのに約97秒かかるので、qt-muse の待ちは長く取る。読めなければ断らず、`note` に理由を書く |
| `progress-artifact` | `publish` が有効（claude-local・claude-cloud） | brief | 人間は途中経過の画や動きを Console のタスクから見て方針を伝えるので、見た目や動きの結果（画像・動画・コマの一覧）を撮るたびに Artifact に publish し、壊れた画でも載せ、URL を qt-report の `artifacts` に `{"kind": "doc"}` で書くよう指示書に足す。Muse には Artifact の道具が無いので当てない。報告の `artifacts` のうち `https://` の URL（`pr` を除く）は、mod が報告を確かめるときにタスクと lease の成果物に結ぶ（`linkReportedArtifacts`。もう結んだものは書き直さない） |
| `recording` | すべて | brief | 人間は録画を Console のタスクから再生するので、録画は mp4 でホストに置き、qt-report の `artifacts` に `{"kind": "video", "ref": "<ホストの絶対パス>"}` で書くよう指示書に足す。mod は報告を確かめるとき、まだ上げていない録画をホストから Hub の録画の置き場へ上げ、タスクの成果物（`kind: video`）にする（`linkReportedVideos`、docs/design/worker-recordings.md） |
| `brief-rules` | プロジェクトの行に `config.brief_rules` があるもの | brief | Hub のプロジェクトの行の `config.brief_rules`（文の並び。プロジェクトごとの決まりと軽い確かめの置き場所はこの鍵1つ）を、指示書の末尾の「プロジェクトの決まり」の節に1回だけ載せる。行に無ければ何も足さない。具体のプロジェクト名や決まりの文はコードに書かず、行の中身だけが決める。`brief_rules` を読むのはこの段だけである |

整理役の lease には、コード作業向けの段（`served-folder`・`leftover-work`・`symptom-acceptance`・`research-follow-up`・`unpushed-work`・`companion-processes` と、指示書に足す段）を当てない。残るのは `workload-budget`・`organizer` と、種類に応じた `worker-plugin`・セッションの片付けだけである。

段を増やすときは、`LifecycleStep` を1件書いて `LIFECYCLE_STEPS` に並べる。エージェントのアダプターや `exec-tools.ts` に具体の処理を直接書かない。Hub を引く段は、片付けの4つ目の引数（`StepEnv` の `hubUrl`）を使う。

`muse-unity` を置く理由: Muse の lease には作業フォルダが無いので `companion-processes` が当たらない。一方で Muse は人間の Mac の本クローン（Worker と同じフォルダ）で Unity を開くので、ほかの lease の確かめなしに閉じると、同じフォルダで動く Worker の Unity を落とす。Hub を引けないときは閉じない。

## 4. Muse のサブチャットのアーカイブ

人間の判断: Muse はサブチャットを分けても大部分の文脈を共有するので、タスクごとに新しいサブチャットを使う。そのため閉じたサブチャットは毎回片付ける。

- **アーカイブで、削除ではない。** 一覧から外れるが、URL からは開け、後から経緯を読める。
- **画面の操作。** 行のメニュー（ピン留め・名前を変更・アーカイブ・削除）を `contextmenu` の出来事だけで開き、「アーカイブ」を名前で押す。本物の右クリックは、画面の下端の行ではメニューが上へ開き、指を離した位置の「削除」を選んで削除の確認を出す（2026-12-03 に実測）。押したあとに削除の確認が出たら押さずに止める。
- **消えたかの確かめ。** 同じ題名の行が1つ減ったかで見る（同じ題名のサブチャットが複数ありうる）。
- **すでに一覧に無い・メインのスレッド**は `archived: false` を返し、段は失敗にしない。
- **人間がそのまま使うサブチャットは残す。** lease のタスクが人間を待つ・人間が止めた（`data.waiting_on` が `human` か `hold`）ものは、閉じるときの段も見回りもアーカイブしない。人間が Muse に直接指示しているスレッドは、Conductor の見回りから外すために lease を閉じても、人間の作業の場として一覧に残す。

## 5. セッションとサブチャットが増え続けないようにする

人間の判断: Claude のセッションと Muse のサブチャットを増やし続けない。

- **閉じる・取り消す・起動に失敗したとき**は、`claude-session` と `muse-thread` の段がアーカイブし、何を片付けたかが exec の結果の `cleanup` に出る。アダプターの `close` はセッションのアーカイブをしない（段が行う）。
- **Muse は使い回さない。** `qt_exec_assign` は Muse の lease を `validation_failed` で断る。作業ごとに `qt_exec_start` で新しいサブチャットを使い、閉じたものは片付ける。
- **Worker が自分で立てた確かめ用のセッション・サブチャット**は、Worker が確かめ終えたらアーカイブしてから報告する。指示書の既定の制約（`DEFAULT_BRIEF_CONSTRAINTS`）に載せている。
- **見回りの取りこぼしの片付け**（`session-archive.ts` の `sweepStaleSessions`。`sweepStaleHosts` の30分おきの見回りの中で走り、1回あたり最大5件ずつ。結果は `staleSessions`）:
  - Claude のセッション: `list_sessions` のうち、Quartetto が立てたもの（題が `[qt]` で始まる・`quartetto` タグ・閉じた lease の `session_id`）で、動いている lease に結びつかず（`session_id`・`lease:<id>` タグ）、動作中でなく、1時間以上動いていないものだけをアーカイブする。人間が自分で開いたものは Quartetto の印が無いので触らない。
  - Muse のサブチャット: 閉じた lease（`released`、新しい50件）の `task_url` が `qt-muse list` にあり、動いている lease の `task_url` でないものだけをアーカイブする。題では見分けられないので、lease に結びつくものだけを対象にする。lease のタスクが `human` か `hold` になったもの（閉じた後に付いたものを含む）と、タスクを引けなかったものは残す。

## 6. Remote Control が使っているフォルダ（served-folder）

起きていたこと: Conductor の台で Conductor の `~/Documents/GitHub/quartetto` や `~/nix-config` のプロジェクトの Worker を始めると、Worker の `claude remote-control --spawn session` が「This folder is already served by a terminal `claude remote-control` on this device」「already served by the Claude app」で断られ、`start_failed` になった。同じフォルダは端末1台につき1つの Remote Control しか使えない（判定は claude.ai 側）。

- **見分け方。** 端末の `claude remote-control` は、作業フォルダ（cwd、Linux は `/proc`、Mac は `lsof`）がプロジェクトのフォルダのプロセスのうち、Quartetto の Worker（`--name "qt-lse_…"`）でないもの。Claude アプリは、Remote Control の daemon が `~/.claude/daemon.status.json`（`CLAUDE_CONFIG_DIR` があればその下）の `workers[].servedFolder.dir` に書く使用中のフォルダで、`supervisorPid` が生きているときだけ信じる。デスクトップの Claude アプリは、`~/Library/Application Support/Claude/remote-control-state.json` の `identities[].folders` のうち `serve` が `on` のもの（キーと `keys[]`）。アプリは Worker が閉じた後のフォルダも受け持ちに入れるので、一度 Worker が使ったフォルダはこれで見分ける。Quartetto の前の Worker が残っているだけなら、いままでどおりアダプターの start が空くまで待つ（FIX-64）。
- **別の clone で、worktree ではない。** worktree は base（Conductor が `main` のまま使う）を二重に checkout できず、アダプターの `git switch "$base"` が断られる。手元の clone から写し（オブジェクトはハードリンク）、`origin` を本物の URL へ向け直して `fetch --prune` する。`.gitignore` のもの（`node_modules`・`.env` など）は写らないので、Worker が入れ直す。
- **置き場は lease ごとに1つ。** デスクトップの Claude アプリが前の Worker の clone を受け持ちに入れるので、同じ場所を次の Worker に使い回さない。Worker の使い回し（`qt_exec_assign`）は控えを引き継ぐので同じ clone を使い、閉じた lease が片付ける。同じ lease の clone が残っていれば使い回し、書きかけの扱いはアダプターの start（`QT_DIRTY`・続きの再開）に任せる。
- **origin の無いリポジトリは写さない。** clone の変更を戻す先が人間のフォルダしか無いので、`needs_input` で断る。
- **アダプターは中身を知らない。** `workDirShell` が `external_ref.prepared_workdir` を作業フォルダとして読むだけで、clone の作り方も Remote Control も知らない。close は用意した作業フォルダを base に戻さない（段がフォルダごと消す）。
- **消すのは置き場の直下だけ。** `prepared_workdir` が `~/.local/share/quartetto/workdirs/<名前>` の形でなければ消さない。

## 7. 落ちた Worker が残した変更（leftover-work）

起きていたこと: Windows の台の WSL が落ちて Worker が消え、作業フォルダに未コミットの変更が残った。`qt_exec_close` は未 push の変更で断り、`qt_exec_cancel` で lease を返した後の同じタスクの `qt_exec_start` は、アダプターの「未コミットの変更が 1 件あるため起動しませんでした」で断られた。

- **誰の変更かは Hub の lease で決める。** 同じホスト・同じプロジェクトの lease を新しい順に引き、今の lease を除く直近の1件を作業フォルダを最後に使った lease とする（1台のホストでは同じプロジェクトは1つしか動かない）。その lease の `external_ref.workdir` が今の作業フォルダで、返却済みで、`release_reason` が `closed`・`stopped`・`reassigned` でなく、`task_id` が今のタスクと同じときだけ、前の Worker が報告を出さずに残したものとみなす。`closed`・`stopped` は close が未コミットの変更を断った後に閉じたので、その後の変更は人間のものかもしれない。`reassigned` は同じ Worker が次の lease で続けている。
- **写す先はホストの `~/.local/share/quartetto/salvage/<前の lease>-<日時>.patch`。** 追跡していないファイルも含める（写しの index に `git add --all --intent-to-add` してから `git diff --binary HEAD`。本物の index は変えない）。`.gitignore` のものは写さず、消さない。
- **戻すのは写せたと確かめた後だけ。** パッチが空でなく `git apply --check -R` が通ってから `git reset --hard HEAD` と `git clean -fd` で戻す。写す・確かめるが失敗したら作業フォルダに触らずに断る。変更を失わない。
- **当てるか捨てるかは新しい Worker が決める。** 指示書の末尾にパッチの場所と前の lease を書き、どちらにしたかを報告に書かせる。写した場所は lease の `external_ref.salvaged_patch`・`salvaged_from_lease` と `qt_exec_start` の結果の `prepare` に残る。
- **作業ブランチのままの書きかけは写さない。** 今のブランチが base でなく前の lease の `brief_branch` と同じなら、アダプターの start が止めた Worker の続きとしてその場で引き継ぐ（`QT_RESUME`）。base 以外のブランチで誰の変更か決められないときも、今までどおりアダプターに任せる。
- **別のタスクの lease・どの lease か分からない変更・Hub を読めないとき**は、base のブランチなら理由（どの lease か、なぜ決められないか）を付けて断り、作業フォルダに触らない。
- **Mac と Windows の台の両方で動く。** スクリプトは `/bin/sh`（Mac の bash、WSL の dash）で動く形だけを使い、作業フォルダが `/mnt/c` でも同じ git の操作で済む。

## 8. Worker の mod をその Worker だけに読み込ませる（worker-plugin）

`quartetto-worker` は user スコープに入れない。人間も Claude を使う台では、人間のセッションにもガードが効いてしまうためである。代わりに、起こす前にホストへ置き場を用意し、Worker の claude の起動に `--plugin-dir` で渡す。

- 起動元の作業コピーがあり、その GitHub の取得元と `operations.repository` が一致するときは、ローカルの既定ブランチからプラグインを取り出す。取得元での `fetch`、`reset`、ブランチの切り替えは行わない。
- **置き場はコミットごとに分ける。** 起動元を使わないホストでは、 `~/.local/share/quartetto/worker-plugin/repo` に quartetto の main を clone し（あれば fetch して最新にし）、`~/.local/share/quartetto/worker-plugin/<コミット>/plugins/quartetto-worker` へそのコミットのプラグインだけを写す。段は置き場を lease の `external_ref.worker_plugin_dir`（と `worker_plugin_sha`）に控え、アダプターの `start` が読む。コミットごとに分けるので、同じホストでほかの Worker が動いていても、その Worker が読んでいる置き場を書き換えずに新しい版を置ける。古いコミットの置き場は残す（1つ約250KB）。
- **渡し方。** claude-api は `claude -p` の引数に `--plugin-dir <置き場>` を足す。claude-local は `claude --plugin-dir <置き場> remote-control --spawn session …` と、claude 本体の引数として `remote-control` の前に置く（`remote-control` 自身の引数には無い）。使い回し（`qt_exec_assign`）では起動し直さないので、最初に読み込んだ版のままである。
- **二重に読み込ませない。** 置き場を渡すときは、lease ごとの settings の `enabledPlugins` で `quartetto-worker@quartetto` と `quartetto-worker@synced` を止める。user スコープや同期で入っている台でも、読み込むのは `--plugin-dir` の写しだけになる。置き場を用意できなかったときは止めない（入っている台ではそちらでガードが効く）。
- **失敗しても Worker は起こす。** clone・fetch・写しの失敗、`claude` に `--plugin-dir` が無いときは、`prepare` に理由を出し、起こしに `worker-plugin` の `attention` を入れる。前に置いた版があれば、最新にできなくてもそれを渡し、その旨を出す。置き場が何も無ければ「Worker のガードが効きません」と出す。user スコープへ入れることはしない。
- **準備の最後に置く。** 前の段（`workload-budget`・`served-folder`・`leftover-work`）が断ったときに無駄に置かない。片付けの口は持たない。
- **Mac と Windows の台の両方で動く。** `/bin/sh` で動く形だけを使い、launchd や ssh の非対話のシェルで `claude` が PATH に無いときのために、NixOS の profile・`/opt/homebrew/bin`・`~/.local/bin` を PATH に足す。`~/.claude` には何も書かない。

## 9. テスト

- `mods/conductor/test/lifecycle.test.ts`: 登録順の準備、断ったときの逆順の片付け、投げた準備と確かめの扱い、片付けの逆順と失敗の切り離し、組み込みの段の当て先。
- `mods/conductor/test/exec-tools.test.ts`: close で未 push なら何もしないこと、close の順序（確かめ → Unity → セッション → 作業フォルダ → lease の返却）、Unity の確認の失敗で閉じ切ること、cancel の順序、Muse の close と cancel でアーカイブすること、Muse の close で本クローンの uloop の Unity を閉じ、ほかの lease や人間が使っていれば閉じないこと、claude-session の段が close・cancel で出ること。
- `mods/conductor/test/session-archive.test.ts`: `claude-session` の段（closed・cancelled・start_failed、セッションの無い lease、失敗の記録）、見回りが人間のもの・lease のあるもの・動作中・できたてに触らないこと、Muse のサブチャットの片付け。
- `tools/qt-muse/test/cli.test.ts`: `archive` の引数。
- `mods/conductor/test/leftover-work.test.ts`: 同じタスクの前の lease の変更をパッチに写して戻してから起動し、指示書と結果の `prepare` にパッチの場所が出ること、別のタスク・分からない変更（lease が無い、閉じた lease、別の作業フォルダ）では触らずに断ること、写せなかったら起動しないこと、作業ブランチのままの書きかけは写さないこと。
- `mods/conductor/test/worker-plugin.test.ts`: 一時フォルダを HOME にして実物のシェルで、置き場が無ければ clone してコミットごとの置き場へ写すこと、同じ版なら置き直さないこと、新しいコミットでは別の置き場に置くこと、更新に失敗したら前に置いた版を渡すこと、置けなければ「ガードが効きません」を出すこと、`~/.claude` に何も書かないこと。`qt_exec_start` で置き場を用意してから `--plugin-dir` 付きで起こし、失敗しても起こして `prepare` と起こしに出すこと。claude-api の起動の引数にも `--plugin-dir` が入ること。
- `mods/conductor/test/served-folder.test.ts`: Remote Control が使っているフォルダでは別の clone で起こし元のフォルダで git を走らせないこと、使っていないフォルダは変わらないこと、起動の失敗・close・cancel で clone を消して `cleanup` に出すこと、書きかけの clone を残して `ok: false` にすること、置き場の外を消さないこと。
- `mods/conductor/test/brief-rules.test.ts`: `brief-rules` の段（`config.brief_rules` が指示書の末尾の節に1回だけ載ること、無いときは何も足されないこと、ほかの鍵は読まないこと）。

## 起動と再利用の共通処理

`exec-dispatch.ts` が Mod の依頼元を確認し、タスクと lease を用意する。`worker-start.ts` は取得済みの lease を受け取り、準備、指示書の組み立て、アダプターの起動、失敗時の片付けを行う。起動元が参照の保存と lease の返却を受け持つ。CLI の起動直前に実行場所を記録する場合、そこから先の通信エラーではプロセスが生きている可能性があるため、起動元に照合を任せる。作業ブランチの扱いは `exec-branches.ts`、エージェントとホストの解決は `exec-context.ts`、報告の確認と成果物の登録は `exec-status.ts` と `exec-artifacts.ts` が担当する。起動に固有の準備は再利用では実行しない。

## ホストでの作業環境

作業場所の解決、ホスト上の実行、lease ごとのパスは `adapters/workspace.ts`、作業ブランチの準備・復帰と未送信の確認は `adapters/workspace-git.ts` が担当する。Claude の設定とプラグイン引数は `adapters/claude-settings.ts` に置く。ほかの CLI やメモリ判定は Claude のセッション実装を経由しない。
