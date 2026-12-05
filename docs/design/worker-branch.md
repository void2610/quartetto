# Worker の作業ブランチの決め方

Worker の作業ブランチは Conductor が決め、指示書の `QT-BRANCH` で渡す。lease の `external_ref.brief_branch` にも同じ名前を控え、報告の検め（qt-report の `branch` が `QT-BRANCH` と一致すること）の基準にする。決め方は `qt_exec_start` と `qt_exec_assign` で同じ（`briefBranchFor`、`mods/conductor/src/exec-tools.ts`）。Worker の mod が push の行き先を `QT-BRANCH` に限る決まりは [worker-push.md](worker-push.md)。

## 決め方

プロジェクトの `config.branch_policy`（`{mode: "pr" | "direct", base}`）は登録で必須で、Hub もアダプターも補わない（[registration.md](registration.md)）。無いプロジェクトでは `qt_exec_start` / `qt_exec_assign` が誤りを返す。base は Worker の作業フォルダを戻す先にもそのまま使う（origin/HEAD から推し量らない）。アダプターは `QT-BRANCH` が base と違うときだけ作業の枝を作る。`QT-PR` が none の報告のコミットは、`QT-BRANCH` の枝で確かめる。

- `branch` を明示したときは、その名前をそのまま使う。既存の PR を続けるときは、Conductor がその PR のブランチ名を明示する。`branch_policy` が direct のプロジェクトで base 以外を明示したときは、そのタスクの PR の artifact（`data.branch`）がその枝を使っていれば PR の続きとして `QT-PR` を open にし（main へ直接入れる運用のリポジトリにも、長く開いている PR の枝はある）、使っていなければ none にする。none の枝では Worker は PR を作らずその枝に push し、Conductor が見て base へ取り込む。
- 明示が無いか base を明示したとき、`branch_policy` が direct のプロジェクトでは、ブランチは base で固定し、`QT-PR` は none。
- 明示が無いときの既定名は `work/<task_id>`。ただし、そのタスクの PR の artifact（`GET /v1/artifacts?task_id=…&kind=pr`、`data.branch`）がすでにその名前を使っているときは、lease ごとの別名 `work/<task_id>-<lease id の頭8文字>` にする。前の Worker の PR を、新しい Worker が気づかずに上書きしないため。Hub から artifact が引けないときは既定名にする。

## 途中でブランチを指示し直す

Conductor が Worker に別のブランチを送り直したら、`qt_exec_set_branch`（`lease_id`・`branch`）で lease の `brief_branch` を同じ名前に更新する。これをしないと、新しいブランチで出した報告が検めに弾かれる。direct のプロジェクトでは、決め方と同じく `brief_pr` も合わせる（base なら none、base 以外はそのタスクの PR がその枝を使っていれば open、いなければ none）。
