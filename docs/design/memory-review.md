# 記憶の見直し

Conductor の記憶（Hub の `memories`）の食い違い・重なり・中身の分からない記録・古くなった記憶を、人間が Console の「記憶」の画面で見直す。画面の手本は `docs/design/console/Memory.dc.html`。

人間の言葉:

- 「記憶関連を確認し、矛盾などを解決するUIを設計しろ」
- 「チェックマークのUIが雑い。あと全部の選択肢に自由記述を足せ」
- 「自分で書き換えるわけではなく、整理役に指示を出す。」
- 「あと、dreaming結果に古い・陳腐化した記憶の削除が全然ないけど」
- 「なんでお前が整理してんの？各社のdreamingを本当に読んだか？非同期ってコンテキストも共有しないって意味だろ？」
- 「各社の例をもとにdreamingを改善しろ」

## 1. 役

| 役 | すること |
|---|---|
| 人間 | 見直しの項目に、選択肢か「自分で書く」で答える。記憶を開いて、整理役に指示を出す。記憶の本文は書かない |
| 整理役 | 会話から記憶を取り出す。記憶を洗い出し、決められる直しは自分で入れ、決められないものだけを見直しの項目にする。「自分で書く」や記憶への指示を読んで、記憶を直す。その回にしたことを記録に残す |
| Hub | 見直しの項目と整理役の記録を持つ。選択肢で決まる直しは、答えを受けたその場で行う |

整理役は、Conductor とは別に1回ずつ起こす。設定が無ければクラウドのセッション（Claude Code のクラウド、環境は Default）、設定があれば選んだ Worker の lease で走る。Conductor の会話も文脈も引き継がず、入力は Hub の記録だけにする。ただし記憶を `CLAUDE.md` と仕組み（ガード・フック・Hub の検証）に照らすため、quartetto のリポジトリを作業フォルダとして読ませる（読むだけで、変えない）。Conductor は整理せず、整理役が書いた記憶を、次の起こしの記憶の索引として読むだけにする。整理を本体の文脈の外に出すのは、各社の仕組み（Anthropic の Dreams、Letta の sleep-time、OpenAI Agents SDK の memory など）と同じ形で、`conductor-memory.md` の「Conductor 本人には整理させない」に合わせるため。

整理役の直しは、人間に見せずにそのまま入れる。置き換え（`supersede`）で残し、古い行の `change_reason` に変えた理由を1行残すので、前の形と理由は記憶の画面の「置き換え済み」で見られる。人間に聞くのは、整理役が決められないときだけにする。

- 会話からの取り出し: Anthropic の memory tool・OpenAI の ChatGPT memory と同じく、会話の中の人間の決め・訂正・好みを記憶へ書く。
- 直しの既定: Mem0 の ADD / UPDATE / DELETE / NOOP と同じく、新しい事実に合わせて古い記憶を整理役が直す（消さずに置き換え済みにする）。
- 回ごとの記録: Anthropic の Dreams のまとめと同じく、その回に足した・直した・聞いたものを残す。
- 会話の切れ目で回す: Letta の sleep-time agent と同じく、人間の発言が止んだ間に整理する。

## 2. 見直しの項目（`memory_reviews`）

| 列 | 中身 |
|---|---|
| `id` | `mrv_` + 16進16桁 |
| `kind` | `conflict`（食い違い）・`overlap`（重なり）・`empty`（中身が分からない）・`stale`（古くなった記憶）・`instruction`（記憶を開いて出した指示） |
| `scope` | 対象の記憶の scope |
| `title` | 一覧に出す1行 |
| `why` | 食い違いなら何が逆かの1行。古くなった記憶なら、なぜもう当てはまらないかの整理役の見立て。ほかはなぜ見直すかの1行 |
| `memory_ids` | 対象の記憶の ID の配列。`conflict` は古い・新しいの順の2件、`stale` は1件 |
| `proposal` | 整理役の案の文（`conflict` のまとめ直し・`overlap` のまとめた文）。無ければ null |
| `status` | `open`（答え待ち）→ `answered`（自由記述の答えで、整理役の待ち）→ `applied`（直した）。`dismissed`（取り下げ） |
| `agenda_id` | 使わない（null）。整理役への指示は Conductor の要対応にしない |
| `choice` | 人間の答えの選択肢の鍵（下の表）。自由記述なら `free` |
| `instruction` | 自由記述・記憶への指示の文 |
| `selected_ids` | チェックで選んだ記憶の ID（`overlap`・`empty`） |
| `created_at`・`answered_at`・`applied_at` | 時刻 |

食い違いとして出すのは、同じ対象について逆のことを言っている組だけにする。語の重なりや主題の一致だけでは出さない（`conductor-memory.md`）。

見直しに出すのは、整理役が決められないものだけにする（4節の「すること」）。食い違いは古いほうが人間の言葉で新しいほうがそうでない組、重なりはまとめると意味が変わる組、古くなった記憶は後の記録で変わったと確かめられないものを、それぞれ出す。引かれていない日数では古いと決めない。それは dreaming の古い記憶の洗い出しが受け持つ。

## 3. 答えと直し

選択肢で決まる直しは、Hub が答えを受けたその場で行い、項目を `applied` にする。整理役を待たない。直しは置き換え（`superseded`）を既定にし、消すときも `deleted` にするだけで行は消さない。

| 種類 | 選択肢の鍵 | Hub がすること |
|---|---|---|
| `conflict` | `newer` 新しい方に合わせる | 古い方を `superseded` にし、新しい方の `supersedes` に古い方を入れる |
| `conflict` | `older` 古い方に合わせる | 新しい方を `superseded` にし、古い方の `supersedes` に新しい方を入れる |
| `conflict` | `merge` 1つにまとめ直す | `proposal` の文で新しい記憶を作り（scope・kind は新しい方から）、2件とも `superseded` にする |
| `conflict` | `keep` 食い違っていない | 何も変えない。同じ組を整理役が出し直さないよう、答えを残す |
| `overlap` | `merge` この文で1つにまとめる | `proposal` の文で新しい記憶を作り、`selected_ids` を `superseded` にする |
| `overlap` | `keep` まとめない | 何も変えない |
| `empty` | `delete` 選んだものを消す | `selected_ids` を `deleted` にする |
| `empty` | `keep` 残す | 何も変えない |
| `stale` | `delete` 消す | 対象の記憶を `deleted` にする（置き換え済みにも残らない） |
| `stale` | `keep` 残す | 何も変えない |
| どれでも | `free` 自分で書く | `answered` にして整理役を待つ |
| `instruction` | （指示の文） | `answered` で作り、整理役を待つ |

まとめて作る記憶の出所は `memory-review:<項目の ID>`、`source_kind` は `human`（人間が選んで決めたため）にする。

## 4. 整理役の動き

### 整理役の設定

整理役をどの Worker で回すかは、Hub の `organizer_settings` の1行で持つ。列は `agent_id`・`provider_id`・`host_id`（どれも null 可）と `updated_at`。3つとも null のときと、行が無いときは、いまのクラウドのセッション（既定）を表す。

読み書きは `GET /v1/organizer/settings` と `PUT /v1/organizer/settings` で、どちらも `{ agent_id, provider_id, host_id }` を返す。PUT は `GET /v1/candidates` の候補と整理役の認証方法を照合する。対象外の組み合わせは 422 で断り、設定を変えない。保存済みの担当が使えない場合は、Console に選択中の担当と理由を表示する。3つとも null の PUT は既定に戻すもので、候補の検査はしない。読みは HUB_TOKEN で通り、書き込みはプライマリの設定と同じく台のトークンでは通さず、HUB_TOKEN でだけ書ける。

整理役の候補は Worker のプロファイル `organizerToken` で決まる。Claude API 互換はホストのファイル、Codex はタスク専用のディレクトリ内のファイルで認証する。Muse は一度だけ有効なコードを引き換えるため、作業用のホストを必要としない。この指定がない Worker は整理役の候補に含めない。既定のクラウドセッションは Worker の選択とは別に指定できる。

### 整理役のトークン

クラウド以外の Worker で整理役を回すときは、HUB_TOKEN を渡さず、整理役の口だけに効く短い命のトークンを渡す。Hub の `organizer_tokens` は `id`・トークンの SHA-256（`token_hash`、引換前は null）・`lease_id`・期限（`expires_at`）・取り消し時刻（`revoked_at`）・引換コードの SHA-256（`redeem_code_hash`、null 可）・引換時刻（`redeemed_at`、null 可）・作成時刻（`created_at`）を持ち、平文は保存しない。寿命は発行から2時間で、引換しても延びない。期限切れ・取り消し済みのトークンは認証で 401 になり、通す口の一覧に無い口は 403 になる。

発行と取り消しは HUB_TOKEN でだけできる。`POST /v1/organizer/tokens` は `{ lease_id, delivery }` を受ける。`delivery` が `direct` なら `{ id, token, expires_at }` を返し、平文はその1回だけ見える。`redeem` ならトークンをまだ作らず `{ id, redeem_code, expires_at }` を返す。Muse は指示書の引換コードを自分の鍵で `POST /v1/organizer/token` に `{ code }` として送り、`{ token, expires_at }` を受け取る。この口だけが Muse の鍵に足されている。引換コードは1回で失効し、2回目・期限切れ・取り消し済みは 401 になる。`POST /v1/organizer/tokens/:id/revoke` は取り消し時刻を書き、何度呼んでも同じ結果を返す。

トークンで通るのは、整理役の指示書が実際に叩く次の口だけにする。agenda と Console の発言は読むだけ通る。`PUT /v1/artifacts` は本文の `kind` が `organizer_run` のときだけ通る。

| メソッドとパス | すること |
|---|---|
| `GET /v1/artifacts` | 前回の `organizer_run` と dreaming の候補を読む |
| `GET /v1/memories` | 記憶を読む |
| `GET /v1/memory-reviews` | 見直しの項目を読む |
| `GET /v1/utterances` | 人間の発言を読む |
| `GET /v1/console/messages` | Console の発言を読む |
| `GET /v1/agenda` | 訂正・苦情を読む |
| `GET /v1/journal/:date` | その日の出来事を読む |
| `POST /v1/memories` | 記憶を足す |
| `POST /v1/memories/:id/supersede` | 記憶を置き換える |
| `PATCH /v1/memories/:id` | 記憶を置き換え済み・消したにする |
| `POST /v1/memory-reviews` | 見直しの項目を作る |
| `POST /v1/memory-reviews/:id/applied` | 見直しの直しを済みにする |
| `PUT /v1/artifacts`（`kind` は `organizer_run` だけ） | その回の記録を残す |

### 起こし方

mod（`mods/conductor/src/organizer.ts`）が、起こしの見回りの各回に `organizerTick` で決める。

| 契機 | 起こす時 |
|---|---|
| 毎日 | 日本時間の日付が変わり、0:30 を過ぎた最初の見回り（Hub の dreaming の後）。1日1回 |
| 人間の指示 | 前に起こした後に `answered` になった見直し（自由記述の答え・記憶への指示）があり、一番新しい答えから 5 分たった時。間に次の答えが来たら、その時刻から数え直す |
| 会話 | 前に起こした後に人間の訂正・苦情（agenda の `rule_candidate`）が届いていて、人間の最後の Console の発言から60分たった最初の見回り。発言の時刻は Console の発言を pick したとき、訂正・苦情の時刻は起こしの見回りが要対応として読んだときに控え、Hub への問い合わせは増やさない |
| dreaming の提案 | 最新の `dreaming_proposal`（`GET /v1/dreaming/latest`）が、前に起こした時刻より後に作られている時。人間に頼まれて Conductor が `qt_dreaming_run` で回した分は、次の見回りで起こす。0:30 より前に cron の提案で起こした分も、その日の毎日の分に数える |

契機が重なったときは、毎日・人間の指示・会話・dreaming の提案の順で1つを選ぶ。どの契機で起こしても、指示書とすることは同じ。

- 担当の指定が無く、接続設定に `operations.organizer_environment_id` がある場合は、セッションを claude-code-remote の `create_session`（claude-cloud アダプターと同じ `$.tool.call` の口）で、その環境に、`source_url` を `operations.repository` の GitHub URL にして作る。どちらも無い場合は起動しない。指示書は `organizerBrief` で、Hub の URL と今日の日付を入れて渡す。起こした時点で、最後に起こした時刻と毎日の日付を進める。設定の読み取りが 404（設定の口が無い古い Hub）のときも未設定としてこの経路に進み、それ以外の読み取りの失敗は起こさず次の見回りで再試行する。
- 設定があるときは、まず設定の組が `GET /v1/candidates?requires=` の候補に出て今すぐ起こせるかを見る。候補に出ない・空きが無い・まだ lease で起こせない種類（互換 API と Codex 以外）の回は起こさず、日付も進めず、次の見回りで再試行する。クラウドへは落とさない。
- lease で起こすときは、`data.organizer` の印を付けた整理役のタスクを作り、`qt_exec_start` と同じ `execStart` で、プロジェクト quartetto・設定の組で lease を取る。QT-BRANCH は base のまま、QT-PR は `none` で、コミットも PR も無い。コード作業向けの準備の段（ブランチ切り替え・未 push の確認・進み具合の Artifact・指示書の決まりの追記）は当てない。
- 整理役の段（`organizer`）が、台に整理役用の別の clone（`~/.local/share/quartetto/workdirs/<リポジトリ>-<lease_id>`）を用意し、人間の clone のブランチは切り替えない。トークンは `POST /v1/organizer/tokens`（`delivery: "direct"`、lease_id 付き）で発行し、台の状態フォルダに権限 600 のファイルで置く。置き場所は互換 API が `~/.local/share/quartetto/organizer-token-<タスクの ID>`、Codex が `~/.local/share/quartetto/organizer-tokens/<タスクの ID>/token`（フォルダは権限 700）で、Codex のアダプターはそのフォルダだけを `--add-dir` で sandbox の読める・書ける範囲に足す（状態フォルダ全体は足さない）。指示書には値ではなく、ファイルから読んで `Authorization` ヘッダーに使う手順だけを書く。閉じるときは段が必ずトークンを取り消し、ファイル（Codex はフォルダごと）と clone を消す。
- 整理役のタスクと lease は、Console のタスク一覧・終わったタスク・検索・lease 一覧と、Conductor の起こしに出さない。タスクの `data.organizer` と lease の控えの印で判定する。
- lease の回は、報告の検証が通り、その回の `organizer_run`（`data.trigger` と `data.agent` がその回と合うもの）があることを確かめてから、毎日の日付と最後に起こした時刻（起こした時刻まで）を進める。報告が検証を通らない回と、2 時間たっても `organizer_run` が無い回は、lease を閉じてトークンを取り消し、mod が `data` を `{ status: "failed", error, trigger, agent }` とした `organizer_run` を残す。日付は進めず、次の起こしまで30分空けて再試行し、同じ契機で続いた失敗の回数をタスクの `data.organizer_failures` に数えて次の回へ引き継ぐ。成功したら数え直す。lease の close が断られたら cancel で閉じ直し、どちらも失敗したらその理由も `organizer_run` の `error` に残す。
- 同時に2つ起こさない。走っている間に来た指示は、終わった後の次の1回で扱う。
- 走っているクラウドのセッションは `get_session` で見て、`working` でなくなったら `archive_session` で片付ける。2 時間たっても `working` なら止まったとみなし、`interrupt_session` してから片付ける。
- 人間が dreaming を頼んだら、Conductor が `qt_dreaming_run` で Hub の `POST /v1/dreaming/run` を叩く。Hub はその日の cron の分（ref は `dreaming:<日付>`）が済んでいても洗い出しを回し、ref を `dreaming:<日付>T<時:分>`（日本時間）にして提案を作る。cron は `dreaming:<日付>` で同じ日の2回目を飛ばす。昇格の候補の agenda の ref は `promotion:` に提案の ref の `dreaming:` より後ろを付けたもの。
- 走っているセッションか lease・最後に起こした時刻・毎日の分を済ませた日付・続いた失敗の回数・最後に失敗した時刻・人間の最後の発言の時刻・最後に見た訂正・苦情の時刻は `~/.local/share/quartetto/organizer.json` に残し、mod を起動し直しても二重に起こさず、60分を数え直さない。

### すること

整理役は Hub を curl で叩く。クラウドでは Hub の鍵が環境のネットワークの秘密で自動で付き、lease では台のトークンのファイルから読んで `Authorization` ヘッダーに付ける。最初に `organizer_run`（`GET /v1/artifacts?kind=organizer_run&order=created&limit=10`）を読み、`data.status` が `failed` でない一番新しい記録の時刻を「前回」とする。失敗の記録は前回に数えない。無ければ直近24時間を前回より後とする。

1. **指示の直し**: `answered` の見直しを読み、人間の言葉どおりに記憶を直す。書き直しは `POST /v1/memories/:id/supersede`（出所は `memory-review:<項目の ID>`、`source_kind` は `human`）、新規は `POST /v1/memories`、消すのは人間が消すと答えたときだけ `PATCH /v1/memories/:id`（`deleted`）。直したら `POST /v1/memory-reviews/:id/applied` で済みにする。意味が取れない指示は直さずに残す。
2. **会話からの取り出し**: 前回より後の人間の発言（`utterances`・Console の発言）・訂正・苦情（agenda の `rule_candidate`、済みも含めて読むだけ）・journal から、記憶に入っていない人間の決め・訂正・好み・事実を `POST /v1/memories` で足す。出所は `organizer:extract`、`source_kind` は `human`、`quote` に人間の発言、分かれば `utterance_id`。同じ中身の記憶があれば足さない。同じ種類の訂正が2回以上あれば教訓1件にまとめ、`quote` に両方の発言を入れる。Conductor への指示や作業の依頼そのものは記憶にしない。人間の言葉を足したり狭めたりしない。
3. **要らない記憶を外す**: 人間が自分で消した記憶（`GET /v1/memories?status=deleted&touch=false`）を手本に、次の種類に当たる記憶を `PATCH /v1/memories/:id`（`superseded`、`reason` に種類と根拠）で外す。一般の決まりに一回きりの経緯がくっついた記憶は、決まりの部分だけの文に置き換える（出所 `organizer:drop`）。人間の言葉から作った記憶を自分で外すのは「CLAUDE.md の写し」と「仕組みで守られている」のときだけで、ほかは `stale` の見直しに出す。ゲームやプロジェクトに頼らない決まりが個別の scope で書かれていたら、`global` にした同じ文で置き換える（出所 `organizer:scope`）。

   | 種類 | 見分け方 |
   |---|---|
   | CLAUDE.md の写し | 同じ意味の決まりが `CLAUDE.md` にある |
   | 仕組みで守られている | ガード・フック・Hub の検証・mod の段が同じことを止める・行う |
   | コードで読める実装の事実 | どう動くか・値・コミットやファイルの場所など、コードか docs を読めば分かる |
   | 一回きりの出来事・作業の進み | 日付のついた障害、1台の一度きりの状態、調べた途中の経過、タスクの進み |
   | 中身の無い記録 | 「承認した」「〜という意向を示している」など、何をする・しないが読み取れない |

   12/13 の棚卸しでは、active 330 件のうち約 216 件がこの5種類に当たった（多いのは CLAUDE.md の写し 78 件、コードで読める事実 51 件、一回きりの出来事 45 件）。Conductor が自分で書き足すこと自体は正しく、書き足した分から要らないものを外すのが整理役の役目になる。
4. **長い記憶の書き直し**: `lesson`・`decision`・`preference` で `content` が120字を超える記憶を、意味を変えずに、何をする・しないの1行へ書き直す。経緯・日付・発言は外す。置き換え（出所は `organizer:shorten`、`content` 以外は古い記憶のまま）で残し、`fact` は書き直さない。手順3で外す種類に当たるものは短くせずに外す（短くした `CLAUDE.md` の写しが残るだけになるため）。
5. **洗い出しと直し**: いまの記憶と dreaming の候補（`dreaming_proposal` の artifact、手がかりのまま）を読み、次の既定で直す。決められないものだけを `POST /v1/memory-reviews` で見直しにする。

   | 見つけたもの | 整理役が直す | 見直しに出す |
   |---|---|---|
   | 食い違い | 新しいほうに合わせ、古いほうを置き換え済みにする | 古いほうが `source_kind` human で新しいほうが human でない（`conflict`） |
   | 重なり | 情報の多い1つの文にまとめ、元を置き換え済みにする。人間の発言を含むなら `source_kind` は human | まとめると意味が変わる（`overlap`） |
   | 古くなった記憶 | 後の記憶・決まりで変わったと Hub の記録で確かめられたら、まだ当てはまる部分だけの文に置き換える（無ければ置き換え済み） | 確かめられない（`stale`） |
   | 中身の分からない記録 | 置き換え済み | 出さない |

   文に置き換えた記憶の出所は、直しの種類に合わせて `organizer:conflict`・`organizer:merge`・`organizer:stale` にする。どの直しにも `reason` を1行付け、古い行の `change_reason` に残す。消す（`deleted`）のは人間が答えたときだけ。人間が見直しで `keep` と答えた組は直さず、出し直さない。同じ組で同じ種類の項目が open・answered にあれば出さない。
6. **記録**: その回に足した・直した・見直しに出したものを、`PUT /v1/artifacts` で `organizer_run` を1件残す（5節）。`data.trigger` と、lease の回は `data.agent`（担当の組）を、指示書で渡された値のまま書く。何もしなかった回も空で残す。

記憶を読むときは `GET /v1/memories?touch=false` を使い、引かれていない記憶の見分け（`last_used_at`）を動かさない。書くのは記憶・見直し・`organizer_run` の記録だけで、agenda と Console は読むだけにする（タスク・lease・判断のカード・Console の発言の pick や返事には触らない）。

## 5. API

| 道 | 使う側 | すること |
|---|---|---|
| `GET /v1/memory-reviews?status=open` | Console・整理役 | 項目の一覧 |
| `GET /v1/memories?touch=false` | 整理役 | 記憶を読む。`last_used_at` を更新しない。置き換え済み・消した行は `change_reason` に変えた理由を返す |
| `POST /v1/memories` | 整理役 | 記憶を足す（会話からの取り出しは出所 `organizer:extract`） |
| `POST /v1/memories/:id/supersede` | 整理役 | 新しい記憶で置き換える。`reason`（200字まで）を古い行の `change_reason` に入れる |
| `PATCH /v1/memories/:id` | 整理役・Console | `{ status, reason? }` で置き換え済み・消したにする。`reason` を `change_reason` に入れる |
| `POST /v1/memory-reviews` | 整理役 | 項目を作る |
| `POST /v1/memory-reviews/:id/answer` | Console | `{ choice, instruction?, selected_ids? }` で答える。選択肢で決まるものはその場で直す |
| `POST /v1/memory-reviews/:id/applied` | 整理役 | 自由記述の直しが済んだ |
| `POST /v1/memories/:id/instruction` | Console | `{ text }` で記憶への指示を出す（`instruction` の項目を作る） |
| `POST /v1/dreaming/run` | Conductor（`qt_dreaming_run`） | dreaming をその場で1回回す。`{ ref, proposals, merged, already }` を返す。同じ分の2回目は `already` |
| `GET /v1/dreaming/latest` | mod の整理役の見回り | 最新の `dreaming_proposal` の `{ ref, created_at }`。索引 `artifacts(kind, created_at)` で1行だけ読む |
| `GET /v1/organizer/settings` | mod の整理役の見回り | 整理役の設定 `{ agent_id, provider_id, host_id }`。未設定・既定のときは3つとも null |
| `PUT /v1/organizer/settings` | Console | `{ agent_id, provider_id, host_id }` で整理役の設定を書く。候補に出ない組は 422、3つとも null は既定に戻す。HUB_TOKEN でだけ書ける |
| `POST /v1/organizer/tokens` | mod | `{ lease_id, delivery }` で整理役のトークンか引換コードを発行する。期限は発行から2時間。HUB_TOKEN でだけできる |
| `POST /v1/organizer/token` | Muse | `{ code }` で引換コードをトークンに替える。1回だけ使える。Muse の鍵でだけできる |
| `POST /v1/organizer/tokens/:id/revoke` | mod | 整理役のトークンを取り消す。何度呼んでも同じ結果。HUB_TOKEN でだけできる |
| `PUT /v1/artifacts` | 整理役・mod | その回の記録を残す。kind は `organizer_run`、ref は `organizer:<日付>T<時:分>`（日本時間）、data は `{ trigger, agent?, extracted: [{ memory_id, reason }], changed: [{ action, old_ids, new_id, reason }], reviews: [{ id, kind }] }`。失敗した回は mod が `{ status: "failed", error, trigger, agent }` で残す |
| `GET /v1/artifacts?kind=organizer_run&order=created&limit=10` | 整理役・mod | 直近の記録。前回は `data.status` が `failed` でない一番新しい1件。`order=created` は作った順 |

Console は自分の `/api/` を通して呼ぶ（Access の内側から Hub の鍵で呼ぶ、既存の道と同じ）。
