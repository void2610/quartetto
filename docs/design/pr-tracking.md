# PR 追跡（GH-07 の突き合わせと PR-01 の結びつけ）

Hub は GitHub の webhook で PR の artifact（kind: pr）の状態を決める（10節）。webhook は取りこぼしうる（Hub が D1 の上限で止まっていた間の配信など）ため、定期処理で GitHub と突き合わせて穴を埋める。

## いまの状態

- Cron は10分おき（`apps/hub/wrangler.toml`）。`handleScheduled` が、失敗した配信の再送（`redeliverFailedDeliveries`、GH-06）と、状態の突き合わせ（`reconcilePrs`）を行う。
- `reconcilePrs` は、merged・closed でない PR の artifact を、`data.synced_at`（最後に確かめた時刻。無ければ最古）の古い順に `RECONCILE_BATCH`（5）件だけ取り直す。
- data に repo・number の無い PR（Conductor が ref だけで足したもの）は、ref の `owner/repo#番号` から読んで突き合わせ、data に書き足す（`prKeyOf`）。
- 読み取りは `artifacts_kind_state` の範囲で開いている PR だけを読む（Console の PR 一覧と同じ書き方）。全件は読まない。
- GitHub の呼び出しはリポジトリごとに installation の照会とトークン取得の2回、PR ごとに1回（`fetchPullRequests`）。App が未設定・読めないときは何もしない（`synced_at` も動かさない）。PR が読めない（404 など）ときは確かめた扱いにして、同じ PR が先頭に居座らないようにする。

## 書き直しの決め方

- GitHub で closed → `nextPrState` の closed の規則で merged / closed にする。
- 開いたまま head の SHA が違う → synchronize の取りこぼしとして open に戻し、CI は pending（CI の無いリポジトリでは null）にする。
- 題・draft・URL・head の違いは data に反映する。
- 変わった PR は `upsertPrArtifact` で書き直す（状態が変われば `artifact` の出来事とタスク状態の再計算が走る）うえで、`pr.reconciled` の出来事（ref・from・to）を残す。
- 合っている PR は `synced_at` だけを書き、`updated_at` は動かさない（Console の並びを乱さない）。

## 確かめ

- `apps/hub/test/github.test.ts` の「GH-07」: 食い違いだけが直り、合っている PR は動かず、件数が絞られ、次の回は続きから確かめる。
- `apps/hub/test/read-cost.test.ts`: 突き合わせの SELECT が `artifacts_kind_state` を使い、読み取り行数が小さい。

## タスクと lease への自動の結びつけ (PR-01)

PR の artifact を作るとき、と PR の head のブランチが変わったときに、Hub が自動でタスクと lease を結ぶ。

- 結ぶ対象: head のブランチが `work/tsk_<16桁の16進>` の形のもの。後ろに `-<lease の頭>` などが付いてもよい。
- task_id: ブランチから取り出した task_id。そのタスクが Hub に無ければ何も結ばない。
- lease_id: そのタスクの active な lease のうち、`external_ref.brief_branch` がブランチと一致するもの。一致するものが無ければ、そのタスクの新しい active な lease。active な lease が無ければ task_id だけ結ぶ。
- 上記の形でないブランチの PR は結ばない。
- 結んだら artifact の event を出し、タスクの状態を計算し直す (task-state.md)。CI の結果や PR の状態の変化でそのタスクが起こされる。

### 付け替えたものは上書きしない

Hub が結んだ task_id は `data.auto_linked_task` に残す。後で Conductor が qt_artifact_upsert で task_id を付け替えると、この値と食い違い、Hub はその PR を結び直さない。Conductor が先に作った artifact (task_id が入っているもの) も同じ。結び直すのは、未結合のものと、Hub が結んだままのものだけ。

## 登録の無いリポジトリの PR

Hub は projects に status: active で登録されたリポジトリの webhook だけを扱う (GH-02)。ただし共通のパッケージ (shared-palette など) のように登録の無いリポジトリでも、タスクに結んだ PR (artifact がすでにあるもの) は、pull_request と pull_request_review の知らせで状態を追う。そうした PR の artifact を新しく作ることはせず、project_id も付けない。

## Conductor の役割

Conductor は Worker の報告を確かめるとき、PR の artifact がタスクに結ばれているかを見る。結ばれていなければ (ブランチ名が上の形でない、など) artifact (kind: "pr") に task_id と lease_id を足す。報告の URL を指定して `GET /v1/prs?ref=…` の照会に成功し、該当する PR がない場合だけ、GitHub App の連携についてタスクに確認事項を登録する。Worker の同じ報告を見直しても確認事項が重複しないように、lease と PR の URL で冪等キーを決める。

実装: apps/hub/src/routes/github.ts (`resolveBranchLink`、`upsertPrArtifact`)、テスト: apps/hub/test/github.test.ts。

## Conductor のマージ (G-08)

マージは人間が行う。人間が Console で PR を指して「マージしろ」と言ったときだけ、その PR を1時間 Conductor のマージに通す。

- **言いつけの読み。** Hub の Console の会話（`/v1/console/conversation`、人間の伝言と Conductor の返事）から、人間の伝言（`note`・`go`）のうち「マージしろ・して・しといて・お願い・頼む」を含み「マージしない・するな・は待」などを含まないものを言いつけとする。カードの答え（`answer`）は選択肢の文を運ぶだけなので数えない。端末の発言は `packages/core/src/pure/origin.ts` の `isHumanUtterance` を通ったものだけが Console の会話に入り、`[qt-wake]` で始まる文（`isModText`）は言いつけに数えない。
- **どの PR か。** 言いつけに PR（URL・`owner/name#番号`・`#番号`・`PR 番号`）があればその PR。無ければ（「マージしろ」「全部マージしろ」）、その言いつけの直前の Conductor の返事に書かれた PR すべて。`#番号` だけの PR は、それまでの返事に書かれた同じ番号の `owner/name` で repo を補い、補えなければ同じ番号のどの repo も指す。
- **照らし方。** マージの呼び出し（`gh pr merge`、`gh api` の `repos/<owner>/<name>/pulls/<番号>/merge`、GitHub の MCP のマージと自動マージ）から repo と番号を取り出し、1時間以内の言いつけの PR と repo・番号の両方が合うものだけを通す。`gh pr merge <番号>` に `--repo` が無ければ cd 先のフォルダの remote で repo を決め、quartetto でないと分かったフォルダと決められないフォルダでは repo 不明にする。1つの呼び出しに複数のマージがあれば、すべてが言いつけに入っているときだけ通す。
- **止めたときの文面。** 言いつけの PR が生きていて別の PR なら、言いつけの PR を並べて止める。指す PR を取り出せない呼び出し（番号の無い `gh pr merge`、GraphQL の `mergePullRequest`）は、番号と `--repo` を書くよう示して止める。番号の無い言いつけで直前の返事に PR が無ければ、どの PR かを Console で人間に聞き返すよう示して止める。

実装: `mods/conductor/src/merge-grant.ts`（`mergeGrantOf`・`extractPrRefs`）、`mods/conductor/src/guards.ts`（`checkG08`・`mergeTargets`）。テスト: `mods/conductor/test/guards.test.ts` の G-08。
