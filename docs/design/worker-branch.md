# Worker の作業ブランチの決め方

起動依頼の `branch` とプロジェクトの `branch_policy` から作業ブランチを決める。既存の PR を続ける場合はそのブランチ名を指定する。MCP では [起動用の各ツール](mcp-events.md#起動時の作業ブランチ) で指定できる。

Worker には指示書の `QT-BRANCH` で伝える。lease の `external_ref.brief_branch` にも同じ名前を控え、報告の `branch` と照合する。Claude Code の Worker Mod が push 先を確認する仕組みは [Worker の push](worker-push.md) を参照。

## 決め方

[作業の準備](../../apps/runner/src/worker-start.ts) では [`briefBranchFor`](../../apps/runner/src/exec-branches.ts) に従う。

プロジェクトの `config.branch_policy`（`{mode: "pr" | "direct", base}`）は登録で必須で、Hub もアダプターも補わない（[registration.md](registration.md)）。base は Worker の作業フォルダを戻す先にもそのまま使う（origin/HEAD から推し量らない）。アダプターは `QT-BRANCH` が base と違うときだけ作業の枝を作る。`QT-PR` が none の報告のコミットは、`QT-BRANCH` の枝で確かめる。

- `branch` を明示したときは、その名前をそのまま使う。`branch_policy` が direct のプロジェクトで base 以外を明示したときは、そのタスクの PR の artifact（`data.branch`）がその枝を使っていれば PR の続きとして `QT-PR` を open にし（main へ直接入れる運用のリポジトリにも、長く開いている PR の枝はある）、使っていなければ none にする。none の枝では Worker は PR を作らずその枝に push し、依頼元が確認して base へ取り込む。
- 明示が無いか base を明示したとき、`branch_policy` が direct のプロジェクトでは、ブランチは base で固定し、`QT-PR` は none。
- 明示が無いときの既定名は `work/<task_id>`。ただし、そのタスクの PR の artifact（`GET /v1/artifacts?task_id=…&kind=pr`、`data.branch`）がすでにその名前を使っているときは、lease ごとの別名 `work/<task_id>-<lease id の頭8文字>` にする。前の Worker の PR を、新しい Worker が気づかずに上書きしないため。Hub から artifact が引けないときは既定名にする。

## 途中でブランチを指示し直す

担当に新しいブランチ名を伝えたら、成果物を照合するブランチも更新する。変更後は対象の実行の状態を読み直す。

- MCP では `get_worker_run` で現在の `lease_id` と `version` を取得する。`control_worker_run` に `project_id`、`request_id`、`lease_id`、`expected_version`、`action: "set_branch"`、`branch` を渡す。

direct のプロジェクトでは `brief_pr` も合わせる。base なら `none`、base 以外はそのタスクの PR がその枝を使っていれば `open`、使っていなければ `none`。
