# ローカルの記憶13件の Hub 移行の提案

Conductor の長期記憶の設計 (docs/design/conductor-memory.md 3.2/6節) に基づく移行の提案です。
**この提案はまだ Hub へ反映していません。** Conductor が内容を確かめ、人間の承認を得てから
`qt_memory_add` で1件ずつ書きます。Hub に同内容の memory が既にあるものは移しません (書き込み前に
`qt_memory_search` で確かめること)。ローカルのファイルは移行後も読み取り専用の控えとして残し、
通常の読み込みには載せません。CLAUDE.md の既存の行と既存の記憶の中身は書き換えません。

出所は全件 `source: "local-memory:<ファイル名>"`、`source_kind: "human"` (人間の発言・訂正が元) とします。
`scope` は全件 `global`、`content` は各ファイルの description を1事実1行に整えたものです (1000字以内)。

| # | ローカルのファイル | kind の提案 | content の提案 |
|---|---|---|---|
| 1 | rules-exist-to-spare-the-human.md | lesson | ルールは人間の手を煩わせないためにある。人間の要望やスムーズな動作を損なうルールは不要で、外すか直し、ルールを理由に止まらない・選ばせない |
| 2 | every-utterance-intent-and-cause.md | lesson | 人間の発言は意図と原因を考えて仕組みを直す。「〇〇は？」にも答えて終えず、言わせた原因を Quartetto で自分から直す |
| 3 | <Mac の名前>-node24-for-verify.md | fact | Conductor の Mac で verify には Node 24 を使う。Conductor の Mac の既定 node は v22 で、nixpkgs#nodejs_24 を PATH に足してから pnpm verify を回す |
| 4 | console-is-the-only-window.md | preference | 人間は Console だけを見る。ポーリングの一時しのぎを解決策にしない |
| 5 | plugin-reload-drops-mcp-tools.md | fact | mod の登録ツールが本体から外れることがある。外からの plugin の入れ直しや Remote Control の最初の発言で qt_* だけ消え、FIX-33 で登録し直す |
| 6 | restart-burdens-human.md | lesson | セッションを変えない。引き継ぎの Markdown は作らない。状態は Hub、方針は Hub の memory、手順は docs/operations.md に置く |
| 7 | design-spec-from-measured-reference.md | lesson | 見た目は手本を測った値で指示する。「〇〇風」は実物を撮って測り、出来上がりは手本と並べて判断する |
| 8 | decisions-as-option-cards.md | preference | 判断は選択肢つきのカードで1件ずつ出す。notes に質問を並べず、選択肢とおすすめを付けて question_to_human にする |
| 9 | dotfiles-stash-breaks-live-settings.md | fact | dotfiles の stash で動いている設定が外れる。~/.claude は dotfiles そのもので、stash や pull で settings.json が書き換わる |
| 10 | verify-ui-all-screens-scrolled.md | lesson | 画面は全画面をスクロールして撮る。スマホとデスクトップ、ライトとダーク、スケルトンが消えてから撮り、遅さは測って不具合にする |
| 11 | conductor-touches-quartetto-not-games.md | lesson | Conductor は mods は直すがゲームは触らない。ゲームは Worker に任せ、穴は仕組みを直す。Mac の使用可否は人間の言葉を Hub の enabled に写す |
| 12 | <Mac の名前>-verify-stacking-crash.md | lesson | Conductor の Mac で verify を積み重ねない。push のやり直しで vitest が残り Unity と重なって Conductor の Mac が落ちた。落ちたら1回で止めて片付ける |
| 13 | no-assumed-human-ownership.md | lesson | 人間は Conductor の Mac を触らない。Conductor の Mac のプロセスを人間のものと決めつけない。Unity は本クローンで1つだけにする |

## 移行の手順 (承認後)

1. 1件ずつ `qt_memory_search` で同内容が Hub に無いことを確かめる
2. 無ければ上の表の kind / scope / source / source_kind で `qt_memory_add` する
3. 全件の移行が済んだら、この文書に移行済みの印 (memory の ID) を追記する

## 移行の状態

Hub へ移したもの（同内容が Hub に無かった5件）:

| # | ローカルのファイル | Hub の memory |
|---|---|---|
| 3 | <Mac の名前>-node24-for-verify.md | mem_5310252bc41242a0 |
| 7 | design-spec-from-measured-reference.md | mem_365a2aee04834a29 |
| 9 | dotfiles-stash-breaks-live-settings.md | mem_a05bc74f92104a72 |
| 10 | verify-ui-all-screens-scrolled.md | mem_fa2181b8652f49c3 |
| 12 | <Mac の名前>-verify-stacking-crash.md | mem_bf272dc2797643ef |

Hub に同内容があり移さなかったもの: 1（mem_afd03c1e1c934668）、2（mem_a69a1f844a364248）、4（mem_148898f63bf54953）、5（Conductor の Mac で mod のツールが外れる件の fact）、6（mem_4aecd9603c0448ed）、8（mem_99d4d3d1c77f4aff）、11（mem_652eb7b095fe4d14）、13（mem_62556d917f13456f）。
