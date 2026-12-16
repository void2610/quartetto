# CI verify（G-11 の push 前の確かめと、報告の受け取りの関門）

G-11 は main への push とデプロイの前に `pnpm verify`（型検査・biome・テスト・生成物の確かめ）を通すことを確かめるガードである。実行は GitHub の hosted ランナーで行い、結果は Hub の記録から読む。

`./quartetto deploy` と `./quartetto wrangler hub|console deploy` も同じ検証を受ける。`--dry-run` は配信の記録を更新しない。対象を省略した一括配信では、CLI が実際に配信した側だけを記録する。

## 選んだ形（この実装）

1. G-11 は push とデプロイの前に、送るコミットの結果を Hub の読み口で1回だけ見る。送るコミットは、push なら refspec の送り元（`git push origin <sha>:main` の `<sha>`。refspec が無ければ HEAD）、デプロイなら HEAD である。確かめは呼び出しの前に走るので、コミットなど HEAD を動かす git の操作（commit・merge・rebase・cherry-pick・revert・reset・pull・am・checkout・switch）と push・デプロイが同じ呼び出しにあれば、verify を見ずに deny する。デプロイとみなすのは、package.json の `deploy`・`deploy:hub`・`deploy:console`（`run`・`--filter` の有無を問わない）、`wrangler deploy`、`wrangler d1 migrations apply --remote`、`wrangler rollback` で、`npx`・`pnpm exec` の前置きがあっても同じに扱う。デプロイは誰が push した sha でも HEAD を確かめるので、Muse が main へ直接 push したコミットも、取り込んでデプロイするときにここで verify を通る。記録が無ければ、そのコミットを一時ブランチ `verify/<sha>` へ push して始め、待たずに deny する（`mods/conductor/src/verify-ci.ts` の `runCiVerify`）。deny の本文には、読み口が passed になってから同じコマンドをやり直すことを書く。
2. その push で GitHub Actions の `verify` ワークフロー（`.github/workflows/verify.yml`）が hosted ランナーの1つの job `verify` で走る。段は typecheck・lint・test・check-generated・check-private の5つで、job の中の step として順に走り、1つが落ちても残りを走らせる。段ごとに job を分けると各 job が分単位に切り上げて数えられ、pnpm install も段の数だけ走って Actions の使用量がかさむので、1つの job にまとめている。落ちた段の名前は job のログの step 名で分かり、Hub の記録では落ちた段が `verify` として出て、末尾の代わりに job の URL が付く。check-private（`scripts/check-private-words.ts`）は、人間の個人に関わる語（マシン名・ユーザー名など）が追っているファイルに無いことを確かめる。語の一覧は repo に置かず、CI では secret `QT_PRIVATE_WORDS`（カンマ区切り）、手元では `~/.config/quartetto/private-words`（1行1語）から読む。一覧が無ければ飛ばす。落ちたときは語を出さず、ファイルと行番号だけを出す。
3. Hub は GitHub の webhook で結果を受け、`verify/<sha>` のブランチのものだけを sha ごとに artifact（kind: `verify_check`、ref: `<repo>@<sha>`）へ記録する（`apps/hub/src/routes/github.ts`）。PR の無い sha でも記録される。全体の結果は GitHub Actions の `check_suite`（action: completed、app が github-actions のもの）の conclusion で決める（success なら passed、それ以外は failed）。check_suite を受けた Hub は、その suite の check run 一覧を GitHub App の installation トークンで1回だけ読み、段ごとの結果（名前・状態・結論・output・job の URL）を同じ行の `data.jobs` に書く。段の output（title・summary・text の末尾）は秘密らしい行を落としてから残す。一覧が読めないときは全体の結果だけを書き、記録済みの段は消さない。
4. 読み口は `GET /v1/ci/verify?repo=<owner/name>&sha=<sha>`（`apps/hub/src/routes/records.ts`）。全体の結果（pending / passed / failed）、段の一覧（jobs）、失敗した段の名前（stage）と出力の末尾（tail）を返す。output の無い段の tail は、その job の URL になる。記録が無ければ `unknown` を返す。G-11 は GitHub の API を叩かず、push やデプロイを試すたびにこの読み口を1回だけ見る。通過の判定は `verifyStatusOf` が行い、段の失敗があればその段で止め、集約 job `verify` の成功か check_suite の success で通す。一部の段だけの成功では通さない。
5. 結果が決まったら一時ブランチは消す。消し損ねても push の判定は変えない（残った `verify/*` は sha が古ければ無害で、次に同じ sha を確かめるときは同じ名前で上書きされる）。

判定:

- passed → main への push（とデプロイ）を通す。
- failed → 落ちた段と出力の末尾を deny の本文に出して止める。
- pending、または一時ブランチを push した後でまだ記録が無い → 走行中として、何分前に始めたかを添えて deny する。push し直さない。Conductor を起動し直して始めた時刻を忘れても、Hub が pending なら走行中とみなす。
- それ以外は下の「時間切れと停止の扱い」に従う。

フックの中では結果を待たない。mod のフックの持ち時間は自分の時間で10秒で、`$.clock.sleep` の待ちもそこに数えられるため、Actions の数分を待つと必ず時間切れになる。待たずに断る形なら、Conductor が push の間ふさがらず、人間の発言にも返せる。

## 報告の受け取りの関門

Worker が済みの報告でコミットを出したら、Runner は `finished` で返す前にそのコミットの CI verify を見る（`mods/conductor/src/report-ci.ts` の `gateFinishedReport`。`qt_exec_status` と見回りの status の両方が通る）。対象は、CI verify を使うプロジェクト（push の関門が `verify/<sha>` を流すのと同じ条件）で、報告にそのリポジトリのコミットがある済みの報告だけである。返却済みの lease は受け取りが済んでいるため対象にしない。

- CI を見るコミットは、報告のブランチの先頭が報告のコミットを含むならその先頭、含まない・読めないときは報告のコミット（複数あれば最後のもの）である。先頭のオブジェクトを手元に取るため Conductor の作業コピーで `git fetch` してから、push の関門と同じ `runCiVerify`（`mods/conductor/src/verify-ci.ts`）を呼んで `verify/<sha>` で始め、Hub の `GET /v1/ci/verify` の結果を見る。新しい CI の口は作らない。
- pending のあいだは報告を `finished` にせず、`working` のまま note に「報告のコミット <sha> の CI を待っています」と出す。
- passed なら今までどおり `finished` で報告を返す。
- failed なら `needs_input` にし、questions に落ちた job の名前と、その job の出力の末尾（Conductor の台の `gh run view <run> --log-failed` から job ごとに30行まで。run は `gh run list --branch verify/<sha> --commit <sha>` で引く）を入れる。gh で読めなければ Hub の記録の段と末尾を入れる。差し戻しは Conductor が行い、Runner は Worker に自動で送らない（落ちた原因が報告の前のコミットにあることがあるため）。
- 同じ sha の CI は1回だけ始める。結果は sha ごとに覚え、status を呼ぶたびに始め直さない（結果が来ないまま20分過ぎたときの走らせ直しは、push の関門と同じ `runCiVerify` の仕組みに従う）。
- CI を始められない・結果を読めないときは受け取りを止めず、`finished` で返して note に「CI を確かめられなかった：理由」を添える。

## ほかの案と比べた理由

- **Muse の VM で走らせる案**: Conductor は Conductor の台で動いており、Muse の VM は別の実行系である。push の判定のために Conductor から Muse の VM へ実行を渡す受け口が無く、VM の空き具合に依存する点も残る。却下。
- **push の後に CI で見るだけの案**: 壊れた main が先に入り、直すまで全員の main が壊れる。G-11 の「push の前に通るかを確かめる」こと自体は変えないという制約に反する。却下。
- **GitHub の API を G-11 が直接見る案**: API を定期的に叩くことになり、トークンの置き場所も増える。Hub が webhook で既に CI の結果を受けている（pr-tracking.md）ので、その記録を読む形にした。

## 時間切れと停止の扱い

- **結果が来ない**: 一時ブランチを push してから20分（install 込みの通常の実行は数分）たっても passed / failed が決まらなければ、次に試したときに一時ブランチを消して push し直し、走らせ直した旨を deny の本文に出す（同じ sha を同じブランチへ push し直すだけでは Actions が走らない）。
- **Hub が止まっている**: 読み口に届かなければ、一時ブランチを push せずに「Hub から結果を読めなかった」旨で deny する。fail-closed（結果が読めない間は通さない）。Hub が戻れば次の push で確かめ直す。
- **Actions が止まっている・webhook が届かない**: 記録が `unknown` / `pending` のまま deny が続く。壊れたコードを通すことはないが、復旧するまで main への push は止まる。これは G-11 を残す以上避けられない代償として受け入れる。
- **一時ブランチへの push 自体が失敗した**: その時点で deny し、git の出力の末尾を理由に添える。
- **Conductor の台の上で verify を走らせる道は残さない**: フォールバックは無い。止まっているときは直るまで待つ。

## 確かめ

- Hub: `apps/hub/test/github.test.ts` の「G-11 の CI verify の記録と読み口」（記録・段と末尾・対象外ブランチの無視・unknown）。
- Conductor: `mods/conductor/test/verify-ci.test.ts`（開始・走行中・起動し直した後の pending・通過と失敗での一時ブランチの削除・20分たった後の走らせ直し・Hub 不達）と `mods/conductor/test/report-ci.test.ts`（報告の受け取りの関門。pending・passed・failed の job と末尾・同じ sha で開始は1回・始められないときの finished）。
- ワークフロー: この変更自体の push で `verify/<sha>` が作られ、Actions が走ることが実地の確かめになる（PR の監視は Conductor が行う）。
