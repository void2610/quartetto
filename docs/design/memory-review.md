# 記憶の見直し

Conductor の記憶（Hub の `memories`）の食い違い・重なり・中身の分からない記録・古くなった記憶を、人間が Console の「記憶」の画面で見直す。画面の手本は `docs/design/console/Memory.dc.html`。

人間の言葉:

- 「記憶関連を確認し、矛盾などを解決するUIを設計しろ」
- 「チェックマークのUIが雑い。あと全部の選択肢に自由記述を足せ」
- 「自分で書き換えるわけではなく、整理役に指示を出す。」
- 「あと、dreaming結果に古い・陳腐化した記憶の削除が全然ないけど」

## 1. 役

| 役 | すること |
|---|---|
| 人間 | 見直しの項目に、選択肢か「自分で書く」で答える。記憶を開いて、整理役に指示を出す。記憶の本文は書かない |
| 整理役 | 記憶を洗い出して見直しの項目を作る。「自分で書く」や記憶への指示を読んで、記憶を直す |
| Hub | 見直しの項目を持つ。選択肢で決まる直しは、答えを受けたその場で行う |

整理役は Conductor が務める。洗い出しのふるいは Hub の日次の dreaming（決まった規則で、完全な重なりは自動でまとめ、食い違いの候補を Conductor の要対応に出す）で、Conductor がその候補と記憶を読んで、見直しの項目を作る。理由は3つある。

- Worker には Hub の記憶の道具が無く、記憶を読み書きできない。
- dreaming は、すでに候補を Conductor の要対応として渡している。
- まとめた文や「何が逆か」の1行は、決まった規則では書けず、記憶の誤った統合の害が大きい。

Conductor の時間を使うが、見直しの件数は少なく、要対応に出たときだけ動く。`conductor-memory.md` の「Conductor 本人には整理させない」は、決まった規則のふるいを Hub に置くことで半分だけ守る形になる。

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

Conductor の道具は `qt_memory_review_list`・`qt_memory_review_create`・`qt_memory_review_applied` と、既存の記憶の道具（`qt_memory_search`・`qt_memory_add`・`qt_memory_supersede`）。

- **洗い出し**: dreaming の要対応（`dreaming:<日付>` の followup）を受けたら、候補と `active` な記憶を読み、`qt_memory_review_create` で項目を作る。中身の古さは決まった規則では見分けられないので、記憶を読んで、後の記憶や今の作りと合わなくなったものを `stale` で出す。これまでの見直しで `keep` と答えた組は出し直さない。元の記憶は変えない。
- **指示の直し**: 自由記述の答えと記憶への指示は、`整理役への指示（…）` の followup として要対応に出る。指示を読んで記憶の道具で直し、`qt_memory_review_applied` で項目を済みにする（followup も閉じる）。

## 5. API

| 道 | 使う側 | すること |
|---|---|---|
| `GET /v1/memory-reviews?status=open` | Console・整理役 | 項目の一覧 |
| `POST /v1/memory-reviews` | 整理役 | 項目を作る |
| `POST /v1/memory-reviews/:id/answer` | Console | `{ choice, instruction?, selected_ids? }` で答える。選択肢で決まるものはその場で直す |
| `POST /v1/memory-reviews/:id/applied` | 整理役 | 自由記述の直しが済んだ |
| `POST /v1/memories/:id/instruction` | Console | `{ text }` で記憶への指示を出す（`instruction` の項目を作る） |

Console は自分の `/api/` を通して呼ぶ（Access の内側から Hub の鍵で呼ぶ、既存の道と同じ）。
