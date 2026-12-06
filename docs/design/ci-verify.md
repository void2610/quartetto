# CI verify（G-11 の push 前の確かめを GitHub Actions へ移す）

G-11 は main への push とデプロイの前に `pnpm verify`（型検査・biome・テスト・生成物の確かめ）を通すことを確かめるガードである。この文書は、その実行場所を mac01 の Conductor の機械から GitHub の hosted ランナーへ移す決め方を記録する。

## いまの形（移行前）

- `mods/conductor/src/verify-run.ts` の `runGuardedVerify` が、push のたびに mac01 の上で `pnpm verify` を走らせていた。
- 実測で最大で約1.8GB・約150秒を使い、空きメモリが2GB未満なら走らせずに断っていた。mac01 はメモリ16GBで、Unity など人間の作業と取り合う。「どこら辺が4GBもいるんだよ。そもそも quartetto なんか Muse の VM で動くだろ」という人間の指摘が発端である。
- 問題: Conductor の機械の空き具合で push の可否が揺れる。重い処理と重なると verify 自体が走らない。

## 選んだ形（この実装）

1. G-11 は push の前に、いまの HEAD を一時ブランチ `verify/<sha>` へ push する（`mods/conductor/src/verify-ci.ts` の `runCiVerify`）。
2. その push で GitHub Actions の `verify` ワークフロー（`.github/workflows/verify.yml`）が hosted ランナーで段ごとに走る。段は typecheck・lint・test・check-generated の4つで、集約 job `verify` が全部の成功を待つ。各段が独立の check run になるため、落ちた段の名前がそのまま分かる。
3. Hub は GitHub の webhook（`check_run`）で結果を受け、`verify/<sha>` のブランチのものだけを sha ごとに artifact（kind: `verify_check`、ref: `<repo>@<sha>`）へ記録する（`apps/hub/src/routes/github.ts` の `upsertVerifyJob`）。PR の無い sha でも記録される。段ごとの output（title・summary・text の末尾）は秘密らしい行を落としてから残す。
4. 読み口は `GET /v1/ci/verify?repo=<owner/name>&sha=<sha>`（`apps/hub/src/routes/records.ts`）。全体の結果（pending / passed / failed）と、失敗した段の名前（stage）と出力の末尾（tail）を返す。記録が無ければ `unknown` を返す。G-11 は GitHub の API を叩かず、この読み口だけを10秒間隔で見る。通過の判定は集約 job `verify` の成功でだけ認める（`verifyStatusOf`）。一部の段の成功では通さない。
5. 結果が決まったら（時間切れでも）一時ブランチは消す。消し損ねても push の判定は変えない（残った `verify/*` は sha が古ければ無害で、次に同じ sha を確かめるときは同じ名前で上書きされる）。

判定:

- passed → main への push（とデプロイ）を通す。
- failed → 落ちた段と出力の末尾を deny の本文に出して止める。
- それ以外は下の「時間切れと停止の扱い」に従う。

## ほかの案と比べた理由

- **Muse の VM で走らせる案**: Conductor は mac01 で動いており、Muse の VM は別の実行系である。push の判定のために Conductor から Muse の VM へ実行を渡す受け口が無く、VM の空き具合に依存する点も残る。却下。
- **push の後に CI で見るだけの案**: 壊れた main が先に入り、直すまで全員の main が壊れる。G-11 の「push の前に通るかを確かめる」こと自体は変えないという制約に反する。却下。
- **GitHub の API を G-11 が直接見る案**: API を定期的に叩くことになり、トークンの置き場所も増える。Hub が webhook で既に CI の結果を受けている（pr-tracking.md）ので、その記録を読む形にした。

## 時間切れと停止の扱い

- **時間切れ**: 20分（install 込みの通常の実行は数分）待っても passed / failed が決まらなければ、時間切れとして deny する。理由には「CI verify が終わらなかった」旨を出す。一時ブランチは消す。もう一度 push を試せば、同じ sha で確かめ直す。
- **Hub が止まっている**: 読み口に届かない間も時間切れまで数え、最後まで届かなければ「Hub から結果を読めなかった」旨で deny する。fail-closed（結果が読めない間は通さない）。Hub が戻れば次の push で通る。
- **Actions が止まっている・webhook が届かない**: 記録が `unknown` / `pending` のまま時間切れになり、上と同じく deny する。壊れたコードを通すことはないが、復旧するまで main への push は止まる。これは G-11 を残す以上避けられない代償として受け入れる。
- **一時ブランチへの push 自体が失敗した**: その時点で deny し、git の出力の末尾を理由に添える。
- **mac01 の上で verify を走らせる道は残さない**: フォールバックは無い。止まっているときは直るまで待つ。

## 確かめ

- Hub: `apps/hub/test/github.test.ts` の「G-11 の CI verify の記録と読み口」（記録・段と末尾・対象外ブランチの無視・unknown）。
- Conductor: `mods/conductor/test/verify-ci.test.ts`（ポーリング・時間切れ・Hub 不達・一時ブランチの push と削除・失敗の段と末尾）。
- ワークフロー: この変更自体の push で `verify/<sha>` が作られ、Actions が走ることが実地の確かめになる（PR の監視は Conductor が行う）。
