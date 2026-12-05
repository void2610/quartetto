# 記憶の見直し

Conductor の記憶（Hub の `memories`）の食い違い・重なり・中身の分からない記録・古くなった記憶を、人間が Console の「記憶」の画面で見直す。画面の手本は `docs/design/console/Memory.dc.html`。

人間の言葉:

- 「記憶関連を確認し、矛盾などを解決するUIを設計しろ」
- 「チェックマークのUIが雑い。あと全部の選択肢に自由記述を足せ」
- 「自分で書き換えるわけではなく、整理役に指示を出す。」
- 「あと、dreaming結果に古い・陳腐化した記憶の削除が全然ないけど」
- 「なんでお前が整理してんの？各社のdreamingを本当に読んだか？非同期ってコンテキストも共有しないって意味だろ？」

## 1. 役

| 役 | すること |
|---|---|
| 人間 | 見直しの項目に、選択肢か「自分で書く」で答える。記憶を開いて、整理役に指示を出す。記憶の本文は書かない |
| 整理役 | 記憶を洗い出して見直しの項目を作る。「自分で書く」や記憶への指示を読んで、記憶を直す |
| Hub | 見直しの項目を持つ。選択肢で決まる直しは、答えを受けたその場で行う |

整理役は、Conductor とは別に起こすクラウドのセッション（Claude Code のクラウド、環境は Default）で、1回ずつ走る。Conductor の会話も文脈も引き継がず、入力は Hub の記録だけにする。Conductor は整理せず、整理役が書いた記憶を、次の起こしの記憶の索引として読むだけにする。整理を本体の文脈の外に出すのは、各社の仕組み（Anthropic の Dreams、Letta の sleep-time、OpenAI Agents SDK の memory など）と同じ形で、`conductor-memory.md` の「Conductor 本人には整理させない」に合わせるため。

整理役の書き直しは、人間に見せずにそのまま入れる。置き換え（`supersede`）で残すので、前の形は記憶の画面の「置き換え済み」で見られる。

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

古くなった記憶は、中身がもう当てはまらない記憶（後の決まりで変わった・今の作りでは成り立たない）を1件ずつ出す。引かれていない日数では決めない。それは dreaming の古い記憶の洗い出しが受け持つ。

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

### 起こし方

mod（`mods/conductor/src/organizer.ts`）が、起こしの見回りの各回に `organizerTick` で決める。

| 契機 | 起こす時 |
|---|---|
| 毎日 | 日本時間の日付が変わり、0:30 を過ぎた最初の見回り（Hub の dreaming の後）。1日1回 |
| 人間の指示 | 前に起こした後に `answered` になった見直し（自由記述の答え・記憶への指示）があり、一番新しい答えから 5 分たった時。間に次の答えが来たら、その時刻から数え直す |
| dreaming の提案 | 最新の `dreaming_proposal`（`GET /v1/dreaming/latest`）が、前に起こした時刻より後に作られている時。人間に頼まれて Conductor が `qt_dreaming_run` で回した分は、次の見回りで起こす。0:30 より前に cron の提案で起こした分も、その日の毎日の分に数える |

- セッションは claude-code-remote の `create_session`（claude-cloud アダプターと同じ `$.tool.call` の口）で、環境 `env_011CUKawfvBMQFhHbEXpWPg9` に作る。指示書は `organizerBrief` で、Hub の URL と今日の日付を入れて渡す。
- 同時に2つ起こさない。走っている間に来た指示は、終わった後の次の1回で扱う。
- 走っているセッションは `get_session` で見て、`working` でなくなったら `archive_session` で片付ける。2 時間たっても `working` なら止まったとみなし、`interrupt_session` してから片付ける。
- 人間が dreaming を頼んだら、Conductor が `qt_dreaming_run` で Hub の `POST /v1/dreaming/run` を叩く。Hub はその日の cron の分（ref は `dreaming:<日付>`）が済んでいても洗い出しを回し、ref を `dreaming:<日付>T<時:分>`（日本時間）にして提案を作る。cron は `dreaming:<日付>` で同じ日の2回目を飛ばす。昇格の候補の agenda の ref は `promotion:` に提案の ref の `dreaming:` より後ろを付けたもの。
- 走っているセッション・最後に起こした時刻・毎日の分を済ませた日付は `~/.local/share/quartetto/organizer.json` に残し、mod を起動し直しても二重に起こさない。

### すること

整理役は Hub を curl で叩く。Hub の鍵は環境のネットワークの秘密で Hub への要求に自動で付く。

1. **指示の直し**: `answered` の見直しを読み、人間の言葉どおりに記憶を直す。書き直しは `POST /v1/memories/:id/supersede`（出所は `memory-review:<項目の ID>`、`source_kind` は `human`）、新規は `POST /v1/memories`、消すのは人間が消すと答えたときだけ `PATCH /v1/memories/:id`（`deleted`）。直したら `POST /v1/memory-reviews/:id/applied` で済みにする。意味が取れない指示は直さずに残す。
2. **長い記憶の書き直し**: `lesson`・`decision`・`preference` で `content` が120字を超える記憶を、意味を変えずに、何をする・しないの1行へ書き直す。経緯・日付・発言は外す。置き換え（出所は `organizer:shorten`、`content` 以外は古い記憶のまま）で残し、`fact` は書き直さない。
3. **洗い出し**: いまの記憶と dreaming の候補（`dreaming_proposal` の artifact）を読み、食い違い・重なり・中身の分からない記録・古くなった記憶を `POST /v1/memory-reviews` で項目にする。同じ組で同じ種類の項目が open・answered にあれば出さず、人間が `keep` と答えた組も出し直さない。元の記憶は変えない。

記憶を読むときは `GET /v1/memories?touch=false` を使い、引かれていない記憶の見分け（`last_used_at`）を動かさない。記憶と見直し以外（タスク・lease・agenda・Console の発言の pick や返事）には触らない。

## 5. API

| 道 | 使う側 | すること |
|---|---|---|
| `GET /v1/memory-reviews?status=open` | Console・整理役 | 項目の一覧 |
| `GET /v1/memories?touch=false` | 整理役 | 記憶を読む。`last_used_at` を更新しない |
| `POST /v1/memory-reviews` | 整理役 | 項目を作る |
| `POST /v1/memory-reviews/:id/answer` | Console | `{ choice, instruction?, selected_ids? }` で答える。選択肢で決まるものはその場で直す |
| `POST /v1/memory-reviews/:id/applied` | 整理役 | 自由記述の直しが済んだ |
| `POST /v1/memories/:id/instruction` | Console | `{ text }` で記憶への指示を出す（`instruction` の項目を作る） |
| `POST /v1/dreaming/run` | Conductor（`qt_dreaming_run`） | dreaming をその場で1回回す。`{ ref, proposals, merged, already }` を返す。同じ分の2回目は `already` |
| `GET /v1/dreaming/latest` | mod の整理役の見回り | 最新の `dreaming_proposal` の `{ ref, created_at }`。索引 `artifacts(kind, created_at)` で1行だけ読む |

Console は自分の `/api/` を通して呼ぶ（Access の内側から Hub の鍵で呼ぶ、既存の道と同じ）。
