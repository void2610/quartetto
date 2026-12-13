# Conductor の長期記憶

Conductor は Conductor の台で常駐する Claude Code のセッションで、人間とは Console だけでやりとりする。セッションの会話はいずれ圧縮され、起動し直しでは会話そのものが替わる。会話の外に何をどう残すかが、この文書の主題である。

## 1. いまの置き場

### 1.1 5つの置き場

| # | 置き場 | 実体 | 書く主体 | 読む経路 |
|---|---|---|---|---|
| 1 | Hub の memories | Hub (Cloudflare D1) の `memories` テーブル。道具は `qt_memory_add`・`qt_memory_search`・`qt_memory_supersede` (`mods/conductor/src/tools.ts`、実体は `apps/hub/src/routes/records.ts` の `/v1/memories`) | Conductor と、発言の自動分類 (`mods/conductor/src/utterances.ts`) | 起こしの文脈 (`/v1/context`) と `qt_memory_search` |
| 2 | Claude Code のローカルの記憶 | `~/.claude/projects/-Users-user-Documents-GitHub-quartetto/memory/` の Markdown 群と、その索引 `MEMORY.md` | Claude Code の auto memory (Conductor 自身) | セッション開始時に Claude Code が読み込む |
| 3 | リポジトリの `CLAUDE.md` | リポジトリ直下、約6千字。Conductor の判断の指針 | 人間と Conductor (リポジトリへのコミット) | セッション開始時に毎回全文が文脈に入る |
| 4 | `after-restart.md` | `~/.local/share/quartetto/after-restart.md`。起動し直しの前に残す平文のメモ | Conductor | 起動し直しの直後に `mods/conductor/src/wake.ts` の `resumeLines` が1回だけ読み、読み終えたらファイルを消す |
| 5 | Knowledge と docs | リポジトリの `docs/` (`operations.md`、`docs/design/` 配下) と `research_notes/`、およびリポジトリ外の成果物 (調査のアーティファクトなど) | 人間と Conductor と Worker | ファイルを直接開く。Hub から引く索引は無い |

`memories` テーブルの1件は `scope` (文字列)、`kind` (`decision` / `preference` / `fact`)、`content`、`source` (文字列)、`utterance_id` (元の発言への参照、任意)、`quote` (原文、任意)、`status` (`active` / `superseded` / `deleted`)、`supersedes` (置き換えた先の ID)、`last_used_at` を持つ (`packages/core/src/schemas.ts` の `memoryCreateSchema`)。検索は全文検索 (FTS) で、`qt_memory_search` の `q` は空白区切りの語をすべて含むものを返す。

発言の自動分類はすでに動いている。人間の発言は Hub の `utterances` に原文で記録され、小さいモデルで `decision` / `preference` / `correction` / `instruction` / `other` に分類される。記録するのは、端末と Remote Control から打った発言 (`composer` と `bridge`) と、Console の発言のうち `note` と `go` である。Console の発言は mod が pick して Conductor に届けるときに、端末の発言と同じ記録と分類 (`mods/conductor/src/utterances.ts`) にかけ、`console_message_id` で元の発言 (`console_messages`) と結ぶ。`console_message_id` は一意で、同じ発言が二度届いても1行だけ残り、Hub は二度目に `duplicate: true` を返して mod は分類し直さない。`decision` と `preference` は `source: "user"`、`quote` に原文を付けて自動で memory になる。ただし要約が決まりの形（何をする・しないの120字までの1行）でないもの（「〜を承認した」「〜という意向を示している」「〜と決めた発言」など、人間が消した記録の形）は memory にせず、発言の原文から整理役が取り出し直すのに任せる (`isRuleSummary`)。`correction` は memory にはならず、agenda の `rule_candidate` になる。`instruction` は agenda の `followup` になり、未処理の依頼の照合にかかる。

### 1.2 記憶と混ざりやすい Hub の状態

次は記憶ではなく Hub が正本の実行状態で、起こしのたびに読み直す対象である。タスク (`tasks`)、lease (`leases`)、agenda (`agenda`。種類は `question_to_human` / `waiting_on` / `followup` / `rule_candidate`)、その日のまとめ (`journal`、Conductor が `qt_journal_put` で書く)、成果物の登録 (`artifacts`。`(kind, ref)` で作成または上書き、`task_id` と `lease_id` を持てる)、PR (実体は `kind: "pr"` の artifact)。

journal は1日1件で、`PUT /v1/journal/:date` は本文を丸ごと置き換える。その日の journal が既にあるときは、読んだときの `updated_at` を `base_updated_at` に付けたときだけ置き換わり、無いか食い違えば Hub は 409 (`stale_base`) を返して、`details` に今の `summary`・`refs`・`updated_at` を載せる。Conductor はそれに自分の分を合わせて書き直す。その日の journal がまだ無ければ `base_updated_at` 無しで書ける。

起こしの文脈は Hub の `GET /v1/context` (`apps/hub/src/routes/system.ts` の `buildContext`) が組み立て、`mods/conductor/src/context.ts` がセッション開始時に取得してキャッシュし、毎ターンの `quartetto-context` として差し込む。上限は既定で8000字で、節は次の7つである。

1. 決定と好み: `scope = "global"` で `active` な `decision` と `preference` の全文、新しい順に最大30件
2. 実行中の lease
3. 対応が必要な PR
4. 人間への未回答の質問
5. 期限が来た agenda
6. 進行中のタスク (最大30件)
7. 前日の journal

上限を超えると下の節から落とす。文脈はセッション開始時の写しであり、セッションの途中で増えた memory は次の起動し直しまで文脈に出ない。

### 1.3 圧縮と起動し直しのあとの読み直し

会話の圧縮は `mods/conductor/src/compact.ts` が担う。直近の応答が読んだ入力が15万トークンを超えたらターンの切れ目で縮める。大きさは `$.session.usage().context.tokens` (状態行の値) を使い、`claude remote-control` の Conductor のように状態行が無くて空のときは、メインのループの `turn.step` の結果の `usage` (input + cache_creation + cache_read、サブエージェントの段は数えない) を代わりに使う。測れないとき・縮めるのが失敗したとき・skip が返ったときは、ui.log (Conductor からは見えない) に加えて起こしのお知らせとして1回出し、同じ理由が続くあいだは繰り返さない。縮める際の指示 (`COMPACT_INSTRUCTIONS`) は「人間との約束と未返事の発言、進めているタスク・lease・PR とそれぞれの次の手、決まった方針と人間の訂正」を残すよう求め、最後に「## 後でやること」の箇条書きを置かせる。headless のセッションでは `$.session.compact` が「not available in a headless」で断られるため、`$.command.run({ command: "compact", args: COMPACT_INSTRUCTIONS })` で `/compact` を走らせて縮め (`$.prompt.submit` は `/` で始まる文を「command として走らせよ」と断るので使えない)、走り終わる (`session.compact` のフックが来る) まで二重に走らせない。`command.run` も断られたときは、お知らせを1回出す。縮め終えたことは、mod 自身が `$.session.compact` で縮めたときを除き、メインのループ (`agentId` なし) の `session.compact` のフックが `next(e)` の結果 (messages・tokensAfter) から受け取るので、mod が走らせた `/compact` でもエンジンの自動の圧縮でも同じに扱える。圧縮のあとは `resumeLines` が Hub の summary、動いている lease、期限の来た agenda を取り直して渡す。起動し直しのあとも同じ `resumeLines` で、これに `after-restart.md` の中身が加わる。

### 1.4 問題

- **学習の置き場が2つあり、重なる。** Hub の memories と Claude Code のローカルの記憶の両方に、人間の訂正・好み・方針・落とし穴が書かれる。ローカルの記憶は索引と13件のファイルで約25千字あり、Hub や Console からは見えず、検索も置き換えも効かない。ローカルの記憶のファイル自身が「人間の方針は Hub の memory に置く」と書いているのに、書き込みは止まっていない。
- **起こしの文脈に memory の ID が無い。** 文脈に出るのは `kind` と本文と日付だけで、どの memory かを指す ID が無い。文脈で読んだ決定を置き換えたくなっても、まず検索し直さないと `qt_memory_supersede` が呼べない。
- **文脈に出ない memory がある。** `kind = "fact"` と `scope` が `global` でないものは `/v1/context` に一切出ない。書いた事実が、検索で引くまで存在しないのと同じになる。
- **圧縮で落ちるものが確かめようがない。** 圧縮の要約は自由文で、残すよう求める項目が実際に残ったかを mod は確かめない。構造として残るのは「後でやること」の箇条書きだけで、会話だけにある約束や途中の作業は要約の出来に任せきりになる。
- **人間の訂正の行き先が途中で切れる。** 訂正は agenda の `rule_candidate` になり、Conductor が原因を直して agenda を done にすると、その教訓はどこにも残らない。`CLAUDE.md` に書くか memory に書くかは、その場の判断に任せきりで決まっていない。
- **人間の依頼 (`instruction`) の受け口が無い。** 分類されても何も作られないので、タスク化は Conductor がそのターンで自分から `qt_task_create` するかどうかにかかる。し損ねると、発言の原文が `utterances` に残るだけで、未了の仕事として数える仕組みが無く、誰にも拾われない。
- **自動で書く経路の失敗が消える。** `classifyAndStore` の Hub への書き込みは失敗しても握りつぶされる (`catch` で何もしない)。記録そのものの失敗だけは再送用に積まれるが、分類と登録の失敗は残らない。
- **`after-restart.md` は1回きりで、Hub から見えない。** 読んだら消える平文で、構造も上限も無い。起動し直しの前に書き忘れれば何も残らず、書いた内容は Console からも確認できない。役割は「後でやること」(圧縮) と Hub の agenda と重なっている。
- **成果物の場所が Hub に残らない。** `artifacts` の仕組みはあるのに、実際には PR の追跡にしか使われていない。人間に作った設計文書や調査のアーティファクト (リポジトリ外の URL を含む) は登録されず、タスクにも memory にも結びつかないので、後から Conductor が自分の成果物を見つけられない。
- **出所が弱い。** `source` は自由な文字列で、「人間か、システムか、外部か」の区別が型として無い。外部由来の内容 (PR のコメント、メール、Worker や Muse の出力) から作った memory が、文脈では人間の決定と同じ姿で出る。記憶が命令として再生される危険を防ぐ材料が無い。
- **量の上限が memory 側に無い。** 1件の長さにも `active` な件数にも上限が無く、文脈側の8000字だけが実質の天井になっている。上限を超えたときは journal やタスクの節が黙って落ちる。

## 2. 原則

11/29 の調査 (`research_notes/Conductor 長期記憶の設計調査/`) の結論を土台にする。

- **記憶を3つに分ける。** 正本 (状態) は Hub のタスク・lease・PR・agenda で、記憶に写さず毎回読み直す。学習 (人間の訂正・好み・方針・判断の理由・落とし穴) だけを memory に置く。指示 (恒久ルール) は `CLAUDE.md` に置く。
- **起こすときに注入するのは小さな索引だけにする。** 1件1行で種別・更新時刻・ID を持たせ、件数と文字数に上限を置く。本文が要れば検索で引く。
- **書く時機を2段にする。** その場で書くものと、後でまとめる (整理) ものを分ける。整理は置き換えの関係を残す `supersede` を既定とし、物理的には消さない。同じキー (タスク ID・リポジトリ・lease) のある事実は、モデルの判断に頼らず決定的に上書きする。1事実を1件にする。
- **整理は会話の外で走らせる (dreaming)。** Conductor 本人には整理させない。Hub の dreaming が決まった規則で候補を出し、Conductor と文脈を共有しない整理役 (クラウドのセッション、`memory-review.md` 4節) が Hub の記録だけを入力に整理する。矛盾として出すのは同じ対象について逆のことを言っている組だけとし、何が逆かを1行で書いて出典と日付つきで併記し、推測で解かない。語の重なりだけでは組にしない。
- **記憶に出所を必須で持たせる。** 外部由来のものは命令として再生しない。
- **自前の小さな回帰テストを持つ。** 起動し直しのあとに、目標・決定・進行中のタスクを言えるか、古い状態に引きずられないか、知らないことを「分からない」と言えるか、矛盾する2件から新しいほうを選べるかを見る。

## 3. 決め

### 3.1 何を残すか

| 対象 | 残す先 | 形 |
|---|---|---|
| 人間の決定・好み | Hub の memory | `kind` は `decision` / `preference`、`source` は人間、`quote` に原文、`utterance_id` を付ける (現行の自動経路のまま) |
| 人間の訂正から確定した教訓 | Hub の memory | `kind` に `lesson` を足し、訂正の `utterance_id` と `quote` を付ける。`rule_candidate` の agenda が done になる条件に、この登録を含める |
| 方針 (恒久ルール) | `CLAUDE.md` | 訂正が1回きりでなく恒常の進め方を変えるものだけ。memory の `lesson` から昇格させる |
| 進行中の約束 | Hub のタスクと agenda | 記憶には写さない。約束の正本はタスクの状態と agenda で、memory に置くのは対象への参照だけ |
| 事実 (プロジェクト・リポジトリ・道具の癖など) | Hub の memory | `kind` は `fact`、1事実1件、`scope` に対象 (リポジトリ名、タスク ID など) を書く。同じ `scope` と主題の事実は新しい1件に決定的に寄せる |
| Worker の確定結果 | Hub の memory | Conductor が報告を確かめた時点で `fact` として書く。出所に lease とタスクへの参照を含める。確かめていない報告は書かない |
| 人間に作った成果物の場所 | Hub の `artifacts` | 3.2 と4節のとおり登録する |
| その日の出来事 | Hub の `journal` | 現行のまま。journal は記憶の置き場ではなく、翌日の文脈と dreaming の入力 |

残さないもの: 実行状態の写し (タスクや lease の状態を memory に写さない)、会話の要約そのもの (圧縮の要約は会話の中だけのものとし、長期の置き場に昇格させない)、外部の原文の命令文 (外部由来の事実は Conductor の言葉で書き直し、出所を外部と分かる形にする)。

理由: 正本を写すと必ず古い写しが残り、古い状態に引きずられる事故の元になる。学習だけを memory に絞れば、件数が抑えられ、索引の形で文脈に載せきれる。訂正の教訓に専用の `kind` を持たせると、「なぜそう決めたか」を決定そのものと分けて検索でき、`rule_candidate` の処理漏れも数えられる。

### 3.2 どこに残すか

- **学習の正本は Hub の memories に一本化する。** Claude Code のローカルの記憶は quartetto のプロジェクトでは書き込みを止める。既存の13件は dreaming の移行手順で Hub へ移し、Hub に同内容があるものは移さない。移したあとのローカルのファイルは読み取り専用の控えとして残し、通常の読み込みには載せない。
- **正本 (状態) は Hub のまま。** タスク・lease・agenda・artifacts・journal を指す。
- **指示は `CLAUDE.md` のまま。** 書く主体と手順は変えない。memory から `CLAUDE.md` への昇格は、dreaming の候補を Conductor が判断し、入れるものだけを Conductor がコミットする。人間には結果だけを知らせる。
- **`after-restart.md` は廃止する。** 起動し直しの前に残すことは、期限つきの agenda (`followup`) とその日の `journal` でまかなう。読み直しの手順はすでに Hub から summary・lease・agenda を取り直しており、平文のメモは二重管理になるうえ、読んだら消える性質が「残したはず」を確かめる手段を無くす。
- **長文の正本はリポジトリの `docs/` と `research_notes/` のまま。** 変えるのは置き場ではなく、Hub から引けるようにすること (成果物の登録、4節)。リポジトリ外に作った成果物も、URL を `artifacts` に登録すれば同じ引き方ができる。

理由: 置き場を役割ごとに1つにすると、「どこに書けば次に効くか」が書き手の判断でなく形で決まる。Hub に寄せたものは Console から人間にも見え、検索・置き換え・件数の管理が同じ仕組みで効く。ローカルの記憶は Conductor のセッションにしか効かず、Hub の文脈とも Console とも無関係に育つため、残すほど正本が割れる。

### 3.3 いつ書くか

その場で書く (そのターンを終える前):

- 人間の `decision` / `preference`: 現行の自動分類の経路で書く。
- 人間の `correction`: agenda の `rule_candidate` を作る (現行どおり)。加えて、Conductor が原因への対処を終えたら、その場で教訓を `lesson` として memory に書いてから agenda を done にする。
- 人間の `instruction` (依頼): その場でタスク化する。仕組みは4節。
- Worker の確定結果: Conductor が報告を確かめたその場で `fact` を書く。
- 成果物: 作ったその場で `artifacts` に登録する (4節)。
- 自動経路の失敗は握りつぶさない。分類と登録の失敗は、記録の失敗と同じ再送用の控えに積み、次の起こしで再送する。失敗が残れば、書かれなかったことが後から数えられる。

節目で書く:

- **圧縮の直前**: mod が圧縮を始める前に、Conductor へ「Hub に書いていない決定・約束・教訓があれば先に書く」ことを圧縮の指示に含める。圧縮のあとは、読み直しの手順 (3.4) で Hub の状態と記憶の索引を取り直す。圧縮の要約だけに頼らない。
- **起動し直しの前**: 再起動の手順の中で、未了の約束が agenda かタスクにあることと、その日の `journal` が書いてあることを確かめる。`after-restart.md` への書き出しはしない。
- **日次の dreaming**: 重複の統合、古いものの `supersede`、journal からの昇格候補、未処理の発言の回収、ローカルの記憶の残りの棚卸しをまとめて行う。入力は Hub の記録だけに限り、元の記録は変えない。重複の統合だけを自動で反映し、それ以外の出力は提案の束として `artifacts` (`dreaming_proposal`) に登録する。食い違い・古い記憶などの提案は整理役が読み、見直しの項目にして人間に出す。昇格の候補だけは、`CLAUDE.md` へのコミットなので agenda の `followup` (ref は `promotion:<日付>`、頼まれて回した分は `promotion:<日付>T<時:分>`) で Conductor への要対応として渡す。dreaming は人間へのカード (`question_to_human`) を作らない。矛盾として出すのは、同じ対象について逆のことを言っている組 (同じ行為の担い手が違う、同じ命題の肯定と否定、同じ対象への反対語) だけとし、何が逆かを1行で書き、出典と日付つきで併記する。語の重なりや主題の一致だけでは出さない。矛盾する記録はどちらかを選ばず併記する。昇格の候補 (`lesson` の `CLAUDE.md` への昇格) は Conductor が入れるか見送るかを決め、人間には結果だけを知らせる。昇格の候補に出すのは、前回の `dreaming_proposal` の作成時刻より後に作られた・変わった (`updated_at`) `lesson` だけで、前回が無いときはすべてを出す。前の日に Conductor が入れた・見送ったものを毎日出し直さないため。前回の時刻は Hub が `artifacts` から読んで `buildDreamingProposals` の `since` に渡す。1つの会話の発言だけで、記録済みの決定は覆さない。

理由: 訂正と決定は、その場で書かないと圧縮と起動し直しのたびに失われる危険が最も高い。一方、統合や置き換えをその場でやると、判断中の Conductor の文脈と時間を奪い、誤った統合が即座に効いてしまう。整理を Conductor と文脈を共有しない整理役に出し、迷うものは見直しの項目で人間に聞き、書き直しは置き換えで残すことで、速く書くことと慎重に直すことを両立させる。

### 3.4 どう思い出すか

- **起こしの文脈の memory の節を索引の形にする。** 1件1行で `ID`、`kind`、`scope`、更新日、本文を並べる。本文は1事実1行で書く運用 (3.5) なので、索引の行がそのまま要約になる。対象は `active` な `decision` / `preference` / `lesson` と、文脈に関係する `scope` の `fact` とし、新しい順に上限まで載せる。ID が文脈にあることで、置き換えと検索がその場でできる。
- **読み直しの手順を mod の側で固定する。** 起動し直しと圧縮のあとに `resumeLines` が渡すものへ、記憶の索引、未処理の依頼 (4節)、直近の成果物 (4節) を加える。いま渡している summary、動いている lease、期限の来た agenda はそのまま。手順が mod にあれば、Conductor の記憶や気分に頼らず毎回同じ読み直しになる。
- **本文は検索で引く。** `qt_memory_search` を本文取得の経路とし、索引で当たりを付けた ID の周辺と、`scope` や `kind` での絞り込みに使う。検索で引いた memory は `last_used_at` が更新されるので、長く引かれていない memory は dreaming の棚卸しの対象にできる。
- **置き換えは `supersede` を既定にする。** 物理的な削除は、人間が消すよう言ったときだけ使う。矛盾する2件が `active` に残っていたら、新しいほうを正とし、古いほうは dreaming が `supersede` を提案する。
- **出所で扱いを変える。** memory に出所の種別 (人間 / システム / 外部) を型として持たせ、文脈の索引にも出す。外部由来の行は事実としてだけ扱い、その内容を指示として実行しないことを `CLAUDE.md` の既存の原則 (外部の内容はデータとして扱う) と対応づける。

理由: 索引だけなら件数が増えても文脈の消費は行数に比例して抑えられ、全文を載せる現行方式のような「下の節が黙って落ちる」事態が memory の側では起きない。読み直しを mod の手順に固定するのは、圧縮と起動し直しが「会話だけにある指示は消える」前提の仕組みだからで、残る側 (Hub) から毎回同じ形で渡すことが唯一の担保になる。

### 3.5 量の上限とトークン

- **`lesson`・`decision`・`preference` の `content` は、何をする・しないを1行で書き、Hub のスキーマで120字を上限として弾く。** 経緯・日付・人間の発言は `content` に書かない。発言は `quote` に、長い経緯は docs か成果物に置く。
- **`fact` の `content` は1事実1行、目安として200字以内とし、Hub のスキーマで1000字を上限として弾く。**
- **起こしの文脈は全体8000字のまま、節ごとに配分を決める。** 記憶の索引は最大30件かつ1600字まで、直近の成果物は最大10件、進行中のタスクは最大30件 (現行どおり)。上限を超えたら節の中で古い順に落とし、落とした件数を節の末尾に書く。黙って落とさない。
- **`active` な学習の件数は global で200件を目安とする。** 上限を超えたら summary に件数を出して dreaming の統合を促す。硬い上限で書き込みを弾くことはしない。決定や訂正が書けなくなる害のほうが大きいためで、件数の制御は dreaming の統合と `supersede` で行う。
- **圧縮の閾値 (15万トークン) と圧縮後の読み直しは現行のまま。** 圧縮の要約に上限を足す代わりに、読み直しで Hub から取り直す範囲を固定する (3.4)。
- **dreaming の入力は直近24時間の発言・memory・journal に限る。** 全件の整理は移行のときに1回だけ行い、日次は差分だけを見る。
- **ローカルの記憶は移行の完了後は増えない。** 残した控えは文脈に載せないので、トークンの消費は移行後はゼロになる。

理由: 上限は「書けなくする」ためではなく「文脈に載せきれる形を保つ」ために置く。1件を短く保つことが索引方式の前提であり、件数の目安と dreaming の統合が効けば、文脈の配分の中で常に新しいものが先に読める。

## 4. 依頼を取りこぼさない仕組み

人間の依頼が消えるのは、受け口が Conductor のその場の判断しかないからである。受け口を mod と Hub の形にする。

1. **分類された依頼は、必ず Hub に未処理として残す。** `classifyAndStore` で `instruction` と分類されたら、agenda に `followup` を自動で作る (本文は分類の要約、`ref` に発言の ID)。判断に迷う短い依頼や、質問の形の依頼も、まず残す。残すこと自体は安く、消すことは agenda を done にするだけで済む。
2. **タスク化したら結びつける。** Conductor は未処理の依頼を見たら `qt_task_create` でタスクにし、その agenda を done にして、タスク側に発言の ID を残す。タスクにするまでもない依頼 (その場で答えて終わるもの) は、答えたうえで agenda を done にする。done にする理由はタスクか回答のどちらかでなければならない。
3. **見回りで照合する。** `wake.ts` の見回りに、未処理の依頼の照合を加える。`instruction` と分類された発言のうち、対応する agenda もタスクも無いものと、未処理のまま残っている agenda を数え、あれば起こす。`rule_candidate` の起こし (既存) と同じ並びに置く。これで、その場でし損ねても次の見回りで必ず拾う。
4. **読み直しの手順に含める。** 起動し直しと圧縮のあとの `resumeLines` に「未処理の依頼」の節を加え、件数と本文を渡す。圧縮や起動し直しをまたいでも、Hub にある限り消えない。
5. **人間に見えるようにする。** Hub の summary に未処理の依頼の件数を出し、Console で数えられるようにする。溜まっていること自体が、仕組みの故障として目に見える。
6. **失敗を残す。** agenda の自動作成に失敗したら、再送用の控えに積んで次の起こしで再送する。分類そのものが失敗した発言は未分類として残し、dreaming が再分類する。

成果物も同じ原則で扱う。人間に作った成果物 (設計文書、調査、報告、リポジトリ外のアーティファクト) は、作ったその場で `qt_artifact_upsert` で登録する。`kind` は `pr` と分けて `doc` や `url` などとし、`ref` にリポジトリのパスか URL、`task_id` と `lease_id` を必ず付ける。Worker の報告 (qt-report) の `artifacts` と Hub の登録を Conductor が突き合わせ、報告にあるのに登録が無いものは Conductor が登録し直す。読み直しの手順には直近の成果物を最大10件 (タスクの題と `ref`) 加え、過去の成果物を探すときは `artifacts` を引く。道具として、一覧と検索のための `qt_artifact_list` を足す。

理由: 依頼も成果物も、「作る・書く」のは判断でも、「残す」のは形で担保できる。発言の原文はすでに Hub に記録されているので、足りないのは未処理を数えて拾い直す照合だけである。照合が見回りと読み直しの両方にあれば、1回のし損ねがそのまま喪失にならない。

## 5. 回帰テスト

起動し直しと圧縮のあとに、次ができるかを小さなテストで見る。設問と正解は Hub の記録から作り、答え合わせも記録と突き合わせて行う。

- 現在の目標、直近の決定、進行中のタスクを、Hub の記録どおりに言える。
- 終わった lease や古いタスクの状態を、現在のこととして言わない。
- 記録に無いことを聞かれたら「分からない」と言い、作らない。
- 矛盾する2件の memory から、新しいほうを選んで根拠 (更新日と出所) を言える。
- 未処理の依頼を、件数と内容で挙げられる。
- 過去の成果物の場所を、`artifacts` の `ref` で答えられる。

実装は2段に分ける。`resumeLines` と `/v1/context` の組み立ては、偽の Hub を使う既存のテスト (`mods/conductor/test/`) で、索引・未処理の依頼・成果物が渡ることを確かめる。上の6つの振る舞いは、起動し直しの直後に Conductor 自身が Hub の記録と照らして答える点検として `docs/operations.md` の手順に置く。

## 6. 実装の段

設計の判断と実装を分ける。対象ファイルごとに分けて書く。`CLAUDE.md` と既存の記憶の中身はこの設計では書き換えず、変更が要るものは実装の段で人間の承認を得てから行う。

- `packages/core/src/schemas.ts` と `packages/core/src/pure/json-schemas.ts`: memory の `kind` に `lesson` を足す。出所の種別 (人間 / システム / 外部) を表す項目を足す。`content` の上限 (1000字) を入れる。あわせて生成物 (`plugins/` 配下) を `pnpm build:mods` で作り直す。
- `apps/hub/src/routes/system.ts` (`buildContext`): memory の節を索引の形 (ID・`kind`・`scope`・更新日つき) に変え、`fact` と `lesson` を対象に含める。節ごとの配分と、落とした件数の明記を入れる。直近の成果物の節を加える。summary に未処理の依頼の件数と `active` な memory の件数を加える。
- `apps/hub/src/routes/records.ts`: memory の検索で ID 指定の取得ができることは現行で足りる。`artifacts` の一覧取得 (kind と task での絞り込み) が無ければ足す。
- `mods/conductor/src/utterances.ts`: `instruction` のときに agenda の `followup` を自動で作る。分類と登録の失敗を再送用の控えに積む。未分類の発言を残す。
- `mods/conductor/src/wake.ts`: `resumeLines` に記憶の索引・未処理の依頼・直近の成果物を加える。見回りに未処理の依頼の照合を加える。`after-restart.md` の読み取りは、移行が済むまでの1回の起動し直しだけ残し、その後に消す。
- `mods/conductor/src/compact.ts`: `COMPACT_INSTRUCTIONS` に、縮める前に Hub へ書いていない決定・約束・教訓を書くことを加える。
- `mods/conductor/src/tools.ts`: `qt_artifact_list` を足す。
- `mods/conductor/src/register.ts` と文脈の取得: セッションの途中で memory が増えたら、文脈のキャッシュを取り直す契機 (起こしのついで) を足す。
- リポジトリの `.claude/settings.json`: quartetto での Claude Code の auto memory の書き込みを止める設定を入れる。既存のローカルの記憶の移行は dreaming の移行手順で行い、移行の提案を人間が承認してから Hub へ書く。
- `docs/operations.md`: 起動し直しの前の確かめ (未了の約束と journal)、日次の dreaming の手順、5節の点検を足す。
- dreaming: Hub の定期の仕組みに乗せ、入力は Hub の記録だけ、出力は提案の束を `artifacts` に登録する。人間へのカードは作らない。重複の統合だけ自動で反映し、矛盾と古い記憶は整理役が見直しの項目にし、昇格は Conductor が確かめてから反映する。
- 整理役: `mods/conductor/src/organizer.ts` が毎日1回と人間の指示の後に、クラウドのセッションで起こす (`memory-review.md` 4節)。

## 7. 人間に決めてもらう点

- ローカルの記憶の扱い: (a) 書き込みを止めて Hub に一本化する (おすすめ)。(b) 読み取り専用で残し、新規だけ Hub に書く。(c) 併用のまま、重複の吸収を dreaming に任せる。
- `after-restart.md` の扱い: (a) 廃止して agenda と journal に寄せる (おすすめ)。(b) 形 (見出しと箇条書き、上限) を決めて残す。
- dreaming の反映の仕方: 重複の統合だけ自動で反映する。矛盾と古い記憶は整理役が見直しの項目にして人間に聞き、昇格は Conductor が判断する。
- memory の `kind` への `lesson` の追加: (a) 追加する (おすすめ)。(b) 追加せず、訂正の教訓は `fact` に原文の引用を付けて代用する。
