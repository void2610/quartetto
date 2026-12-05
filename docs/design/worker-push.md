# Worker の push の行き先 (W-05)

Worker の mod（`mods/worker`）は、lease を受けたセッションの Bash の `git push` を見て、行き先が指示書の `QT-BRANCH` 以外なら止める。作業ブランチの決め方は [worker-branch.md](worker-branch.md)。

## lease を受けたことの読み取り

- セッションの最初のプロンプトの `QT-LEASE` / `QT-TASK` / `QT-BRANCH` / `QT-PR` の行を読む（`parseBriefHeaders`、`packages/core/src/pure/brief.ts`）。send_message で届いた指示書は `<cross-session-message>` に包まれて各行が字下げされるので、行頭の空白を許す。
- lease を受けたセッションへ人間以外から届いた次の指示書（`qt_exec_assign` の使い回し）に別の `QT-LEASE` があれば、lease・タスク・ブランチ・`QT-PR` を読み直す。

## 行き先の読み方

- `&&`・`||`・`;`・`|`・改行で分けた節のすべてから `git push` を探す。`git -C <dir>`・`git -c <k=v>` などの大域オプションを飛ばし、`-q`・`-o <値>` などの push のオプションを除いた残りの1つ目を remote、2つ目から後をすべて refspec として読む。
- 各 refspec の行き先は `src:dst` の `dst`、`src` だけなら `src`。先頭の `+` と `refs/heads/` は外す。行き先が `HEAD` か refspec が無いときは現在のブランチで判定する。`--all`・`--mirror`・`--branches` は止める。
- 行き先のどれか1つでも `QT-BRANCH` と違えば止める。強制 push（`--force`・`--force-with-lease`・`-f`・`+refspec`）は常に止める。
- `QT-PR: none` では、同じセッションで `git pull --rebase` を走らせるまで push を止める。

## 人間の言いつけで main への push を通す

人間の命令は最優先なので、人間がその Worker のセッションにじかに main への push を言いつけたら、その時から1時間は行き先が `main` の push を通す（`mainPushGrantedUntil`、`mods/worker/src/worker.ts`）。Conductor の G-08（docs/design/pr-tracking.md）と同じく、人間の言いつけから1時間だけ通す。

- 数えるのは、origin が `composer`・`bridge` の人間の発言だけ（`isHumanUtterance`、`packages/core/src/pure/origin.ts`。Conductor の発言の記録と同じ判定）。`[qt-wake]` や Conductor からの send_message は数えない。
- 言いつけは「main に push しろ / して / しといて / せよ / お願い / 頼む」（push はプッシュでもよい）。「main に push するな / しない / しては」などの打ち消しは数えない。いちばん新しい言いつけから1時間を数える。
- 通すのは `main` だけで、ほかの枝や強制 push は止めたまま。
