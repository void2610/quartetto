# 記憶の見直し

Quartetto の記憶は Hub に保存する。作業やプロジェクトを引き継ぐときの注意点を残せる。対話エージェントの会話履歴や個人設定は接続元で管理する。Dot・Duet・Muse を切り替えたときに、これらを Hub へ自動的に取り込むことはない。

## 操作する場所

Console の「記憶」では、スコープを選んで記憶を追加し、内容や修正待ちの指示を確認できる。複数のプロジェクトにまたがる情報を扱うため、MCP では [Hub 全体の操作を許可した接続](mcp-events.md#console-全体の操作) で必要なツールだけを有効にする。

| 目的 | MCP ツール |
| --- | --- |
| 登録済みの記憶、未回答の見直し、修正待ちを読む | `console_memory` |
| 記憶を登録・削除する | `console_add_memory` · `console_delete_memory` |
| 重複をまとめ、見直す候補を探す | `console_organize` |
| 既存の記憶に修正指示を残す | `console_memory_instruction` |
| 整理を依頼する際の担当候補を保存する | `console_organizer_settings` |
| 見直しの選択肢に回答する | `console_memory_review` |
| 修正済みの指示を一覧から外す | `console_mark_memory_applied` |

## 候補を探す

「見直し候補を探す」を選ぶと、Hub が有効な記憶を対象に調べる。重複として統合した古い記憶は `superseded` にする。食い違いや長く使われていない記憶は、人が内容を確認してから判断する。担当の設定は `console_memory` で参照できる。設定の保存や候補の検索で Worker は起動しない。自分で記憶の内容を判断できないときは、必要な範囲だけを明示して別途依頼する。Monitor は利用量の収集だけを行う。

## 回答の扱い

`memory_reviews` は対象の記憶の ID、見直しの理由、選択肢への回答を記録する。`open` は未回答、`answered` は自由記述で回答した後や修正指示を記録した状態、`applied` は反映済みを表す。選択肢で処理が決まるものは Hub がその場で反映する。

| 種類 | 選択肢の鍵 | Hub がすること |
|---|---|---|
| `conflict` | `newer` 新しい方に合わせる | 古い方を `superseded` にし、新しい方の `supersedes` に古い方を入れる |
| `conflict` | `older` 古い方に合わせる | 新しい方を `superseded` にし、古い方の `supersedes` に新しい方を入れる |
| `conflict` | `merge` 1つにまとめ直す | `proposal` の文で新しい記憶を作り（scope・kind は新しい方から）、2件とも `superseded` にする |
| `conflict` | `keep` 食い違っていない | 何も変えない。同じ組への回答を残す |
| `overlap` | `merge` この文で1つにまとめる | `proposal` の文で新しい記憶を作り、`selected_ids` を `superseded` にする |
| `overlap` | `keep` まとめない | 何も変えない |
| `empty` | `delete` 選んだものを消す | `selected_ids` を `deleted` にする |
| `empty` | `keep` 残す | 何も変えない |
| `stale` | `delete` 消す | 対象の記憶を `deleted` にする（置き換え済みにも残らない） |
| `stale` | `keep` 残す | 何も変えない |
| どれでも | `free` 自分で書く | `answered` として修正内容を残す |
| `instruction` | （指示の文） | `answered` で作成して指示を残す |

自由記述の指示を保存しても、本文は自動で書き換わらない。本文を修正し、`console_memory` で確認した後で「修正待ち」の「対応済みにする」から「完了を記録」を選ぶ。MCP では `console_mark_memory_applied` に修正指示の `id` を渡す。この操作は修正待ちの状態だけを更新する。記憶の変更は、その記憶を追加した対話エージェントの過去の会話には反映されない。
