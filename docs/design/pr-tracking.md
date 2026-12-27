# PR の追跡とタスクへの関連付け

Hub は GitHub の webhook で PR の artifact（kind: pr）の状態を決める。webhook は取りこぼしうる（Hub が D1 の上限で止まっていた間の配信など）ため、定期処理で GitHub と突き合わせて穴を埋める。

## いまの状態

- Cron は10分おき（`apps/hub/wrangler.toml`）。`handleScheduled` が、失敗した配信の再送（`redeliverFailedDeliveries`）と、状態の突き合わせ（`reconcilePrs`）を行う。
- `reconcilePrs` は、merged・closed でない PR の artifact を、`artifacts.synced_at` 列（最後に確かめた時刻。無ければ最古）の古い順に `RECONCILE_BATCH`（5）件だけ取り直す。列が空の間は古い `data.synced_at` を読み替え、次に確かめたときに列へ移る（migration では既存の記録を書き換えない）。列に値が入った後は列を優先する。
- data に repo・number の無い PRは、ref の `owner/repo#番号` から読んで突き合わせ、data に書き足す（`prKeyOf`）。
- 読み取りは `artifacts_kind_state` の範囲で開いている PR だけを読む（Console の PR 一覧と同じ書き方）。全件は読まない。
- GitHub の呼び出しはリポジトリごとに installation の照会とトークン取得の2回、PR ごとに1回（`fetchPullRequests`）。App が未設定・読めないときは何もしない（`synced_at` も動かさない）。PR が読めない（404 など）ときは確かめた扱いにして、同じ PR が先頭に居座らないようにする。

## 書き直しの決め方

- GitHub で closed → `nextPrState` の closed の規則で merged / closed にする。
- 開いたまま head の SHA が違う → synchronize の取りこぼしとして open に戻し、CI は pending（CI の無いリポジトリでは null）にする。
- 題・draft・URL・head の違いは data に反映する。
- 変わった PR は `upsertPrArtifact` で書き直す（状態が変われば `artifact` の出来事とタスク状態の再計算が走る）うえで、`pr.reconciled` の出来事（ref・from・to）を残す。
- 合っている PR は `synced_at` 列だけを書き、`data` と `updated_at` は動かさない（data を書くと式の索引まで書くため。一覧の並びも乱さない）。順番を決める時刻そのものは毎回進めるので、同じ PR が先頭に居座らず次へ回る。

## 確かめ

- `apps/hub/test/github.test.ts` の「PR の状態の突き合わせ」: 食い違いだけが直り、合っている PR は動かず、件数が絞られ、次の回は続きから確かめる。
- `apps/hub/test/read-cost.test.ts`: 突き合わせの SELECT が `artifacts_kind_state` を使い、読み取り行数が小さい。

## タスクと lease への自動の結びつけ

PR の artifact を作るとき、と PR の head のブランチが変わったときに、Hub が自動でタスクと lease を結ぶ。

- 結ぶ対象: head のブランチが `work/tsk_<16桁の16進>` の形のもの。後ろに `-<lease の頭>` などが付いてもよい。
- task_id: ブランチから取り出した task_id。そのタスクが Hub に無ければ何も結ばない。
- lease_id: そのタスクの active な lease のうち、`external_ref.brief_branch` がブランチと一致するもの。一致するものが無ければ、そのタスクの新しい active な lease。active な lease が無ければ task_id だけ結ぶ。
- 上記の形でないブランチの PR は結ばない。
- 結んだら artifact の event を出し、タスクの状態を計算し直す (task-state.md)。CI の結果や PR の状態の変化でそのタスクが起こされる。

### 付け替えたものは上書きしない

Hub が関連付けた `task_id` は `data.auto_linked_task` に残す。後からタスクを手動で変更した場合や、最初から手動で指定された場合は自動で上書きしない。

## 登録の無いリポジトリの PR

Hub は projects に status: active で登録されたリポジトリの webhook だけを扱う。ただし共通のパッケージ (shared-palette など) のように登録の無いリポジトリでも、タスクに結んだ PR (artifact がすでにあるもの) は、pull_request と pull_request_review の知らせで状態を追う。そうした PR の artifact を新しく作ることはせず、project_id も付けない。

## 結果の確認

対話エージェントは `list_task_artifacts` で対象の PR を確認する。見つからないときは、報告された URL、リポジトリ、[ブランチ名](worker-branch.md) とタスク ID を照合する。関連付けや [CI の結果](ci-verify.md) はマージの操作とは独立している。

実装: apps/hub/src/routes/github.ts (`resolveBranchLink`、`upsertPrArtifact`)、テスト: apps/hub/test/github.test.ts。
