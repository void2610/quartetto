# Worker の準備と後片付け

[Runner](worker-starts.md) は Hub から取得した割り当てごとに Worker を準備し、同じ担当の実行を監視し、結果と後片付けの記録を返す。MCP コネクタの会話を開き続ける必要はない。

## 実行の流れ

1. [起動依頼](worker-starts.md) を取得し、プロジェクト・ホスト・AI・作業フォルダ・lease を照合する。[会話の再利用](worker-reuse.md) では元の実行記録も調べる。
2. `apps/runner/src/worker-start.ts` が実行環境を準備し、プロジェクトの規則、作業ブランチ、完了条件を含む指示書を組み立てる。アダプターが Worker を起動し、Runner は起動先を記録して Hub に報告する。
3. `apps/runner/src/worker-runtime.ts` が進捗と [追加指示](worker-instructions.md) を照合する。終了直後に前のプロセスがまだ存在する場合は、再開や後片付けを待つ。
4. 報告と [成果物](worker-recordings.md) を検査する。該当する場合は [CI](ci-verify.md) や、未送信の変更、未確認の症状も調べる。終了条件が満たされていなければ、担当を保持して理由を返す。
5. 指示の受付を閉じ、後片付けをして Hub に報告する。Hub が担当を解放し、[タスクの状態](task-state.md) を再計算する。報告を送れなかった場合は [ホスト側の記録](worker-starts.md#mac-での実行と復旧) から再送する。

## 準備と後片付けの順序

`apps/runner/src/lifecycle.ts` は `prepare`、`brief`、`closeCheck`、`cleanup` の処理をまとめる。登録順は `lifecycle-steps.ts`、Worker ごとの追加処理は `adapters/registry.ts` を参照する。

- 準備は登録順、後片付けは逆順に行う。途中で起動に失敗した場合も準備済みのものを片付ける。
- 終了できるか確認できないときは作業環境を残す。後片付けに入った後、個別の処理に失敗した場合は `cleanup` に結果を記録して残りを続ける。
- 取り消しでは先に実行を停止する。停止を確認できるまでは、作業中のファイルを使っているプロセスを片付けたり、担当を解放したりしない。
- 同じ会話を使う場合もタスクごとに準備と後片付けを行う。

## 主な処理

| 名前 | 役割 |
| --- | --- |
| `workload-budget` | Mac で重い処理を始める前に端末の余裕を調べる。余裕の無い間は、Runner が依頼を引き受けずに並ばせておく。引き受けた直後に埋まったときだけ断る |
| `leftover-work` | 作業フォルダに残っている変更を確認する。前回中断した同じタスクのものは引き継ぎ、ほかの作業のものがあれば起動しない |
| `worker-plugin` | Claude Code の Worker 用プラグインを準備する |
| `work-folder`・`recording`・`brief-rules` | 使う作業フォルダ、録画の報告方法、プロジェクトの規則を指示書に含める |
| `unpushed-work` | 未送信の変更を確認する |
| `companion-processes` | 作業フォルダに結びついた [関連プロセス](worker-reuse.md#4-一体プロセスcompanion-processes) を終了する |
| `muse-thread`・`muse-unity` | 対象のスレッドをアーカイブし、その作業で開いた Unity を閉じる。対象は、始める前には無く、ssh 越しに開かれ、リポジトリと同じ名前のフォルダを開いているもの。人が操作している Unity は残す |
| `codex-thread` | Codex の会話を App Server の `thread/archive` でアーカイブし、Codex の一覧に残さない。再利用で続きを送る前に、アーカイブ済みなら `thread/unarchive` で戻す |

Muse はタスクごとに新しいスレッドを使う。アーカイブしたスレッドは URL で経緯を確認できる。

## 作業フォルダ

各マシンにある既存のクローンを使い回す。作業ごとの複製は作らない。ゲームのように大きいリポジトリでは、複製のたびに数 GB の容量と、アセットを取り込み直す時間がかかるためである。

- **場所。** [作業フォルダの設定](runner-install.md#作業フォルダ) で決まる 1 か所。`adapters/workspace.ts` の `workDirShell` が返す。
- **作業ブランチ。** `adapters/workspace-git.ts` が、起動時に base を最新にしてから作業ブランチへ切り替え、終了時に base へ戻す。
- **ほかの作業の変更があるとき。** 未コミットの変更や未 push のコミットには触れず、`needs_input` で起動を断る。依頼元は別のマシンを選ぶか、人に確認する。マシンを指定していない依頼では、Hub が途中の作業の無いマシンを先に選ぶ。
- **指示書。** `work-folder` が、マシンの名前とフォルダのパス、複製を作らないことを書く。Muse のフォルダは Runner が起動前に調べないので、着手前の確認と、ほかの作業の変更があったときに返すことも書く。
- **依頼元への案内。** 複製を作る指示を書かないことを、MCP サーバーの `instructions` で伝える。

## 中断した Worker が残した変更

- **誰の変更かは Hub の lease で決める。** 同じホスト・同じプロジェクトの lease を新しい順に引き、今の lease を除く直近の1件を作業フォルダを最後に使った lease とする（1台のホストでは同じプロジェクトは1つしか動かない）。その lease の `external_ref.workdir` が今の作業フォルダで、返却済みで、`release_reason` が `closed`・`stopped`・`reassigned` でなく、`task_id` が今のタスクと同じときだけ、前の Worker が報告を出さずに残したものとみなす。`closed`・`stopped` は close が未コミットの変更を断った後に閉じたので、その後の変更は人間のものかもしれない。`reassigned` は同じ Worker が次の lease で続けている。
- **写す先はホストの `~/.local/share/quartetto/salvage/<前の lease>-<日時>.patch`。** 追跡していないファイルも含める（写しの index に `git add --all --intent-to-add` してから `git diff --binary HEAD`。本物の index は変えない）。`.gitignore` のものは写さず、消さない。
- **戻すのは写せたと確かめた後だけ。** パッチが空でなく `git apply --check -R` が通ってから `git reset --hard HEAD` と `git clean -fd` で戻す。写す・確かめるが失敗したら作業フォルダに触らずに断る。変更を失わない。
- **当てるか捨てるかは新しい Worker が決める。** 指示書の末尾にパッチの場所と前の lease を書き、どちらにしたかを報告に書かせる。写した場所は lease の `external_ref.salvaged_patch`・`salvaged_from_lease` に残る。
- **同じタスクの作業ブランチはその場で続ける。** 今のブランチが base 以外で、同じタスクの直前の lease の `brief_branch` と一致すれば、アダプターがその場で再開する。
- **別のタスクや持ち主が分からない変更は引き継がない。** 作業フォルダにもブランチにも手を加えず、理由を付けて起動を断る。起動前に、未追跡ファイルやステージ済みの変更に加え、現在の HEAD から到達できる未 push のコミットを調べる。リモートのないリポジトリでは未 push の判定を行わない。
- **Mac と Windows の台の両方で動く。** スクリプトは `/bin/sh`（Mac の bash、WSL の dash）で動く形だけを使い、作業フォルダが `/mnt/c` でも同じ git の操作で済む。

## Claude Code の Worker プラグイン

`quartetto-worker` は user スコープに入れない。人間も Claude を使う台では、人間のセッションにもガードが効いてしまうためである。代わりに、起こす前にホストへ置き場を用意し、Worker の claude の起動に `--plugin-dir` で渡す。

- 起動元の作業コピーがあり、その GitHub の取得元と `operations.repository` が一致するときは、ローカルの既定ブランチからプラグインを取り出す。取得元での `fetch`、`reset`、ブランチの切り替えは行わない。
- **置き場はコミットごとに分ける。** 起動元を使わないホストでは、 `~/.local/share/quartetto/worker-plugin/repo` に quartetto の main を clone し（あれば fetch して最新にし）、`~/.local/share/quartetto/worker-plugin/<コミット>/plugins/quartetto-worker` へそのコミットのプラグインだけを写す。段は置き場を lease の `external_ref.worker_plugin_dir`（と `worker_plugin_sha`）に控え、アダプターの `start` が読む。コミットごとに分けるので、同じホストでほかの Worker が動いていても、その Worker が読んでいる置き場を書き換えずに新しい版を置ける。古いコミットの置き場は残す（1つ約250KB）。

- Claude Code と Claude 互換 API の Worker は `claude -p` の起動時に `--plugin-dir` を渡す。ホスト全体のプラグイン設定を書き換えない。
- 読み込みに失敗した場合は、準備結果と使用する CLI の対応状況を調べる。

## 検証

`apps/runner/test/` の `lifecycle.test.ts`、`work-folder.test.ts`、`leftover-work.test.ts`、`leftover-refusal.test.ts`、`worker-plugin.test.ts`、`worker-reuse.test.ts` が準備、終了、引き継ぎを検証する。`apps/hub/test/mcp-runner-e2e.test.ts` では実際の Runner プロセスとテスト用 CLI を使って、再起動後も作業が重複しないことを確かめる。
