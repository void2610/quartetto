# Worker の push 先

Claude Code の Worker Mod（`mods/worker`）は、lease を受けたセッションの Bash の `git push` を見て、行き先が指示書の `QT-BRANCH` 以外なら止める。作業ブランチの決め方は [worker-branch.md](worker-branch.md)。

## lease を受けたことの読み取り

`mods/worker/src/register.ts` は最初の指示書から `QT-LEASE`、`QT-TASK`、`QT-BRANCH`、`QT-PR` を読む。セッションを [再利用](worker-reuse.md) するときは、新しい lease の指示書で対象を更新する。

## 行き先の読み方

- `&&`・`||`・`;`・`|`・改行で分けた節のすべてから `git push` を探す。`git -C <dir>`・`git -c <k=v>` などの大域オプションを飛ばし、`-q`・`-o <値>` などの push のオプションを除いた残りの1つ目を remote、2つ目から後をすべて refspec として読む。
- 各 refspec の行き先は `src:dst` の `dst`、`src` だけなら `src`。先頭の `+` と `refs/heads/` は外す。行き先が `HEAD` か refspec が無いときは現在のブランチで判定する。`--all`・`--mirror`・`--branches` は止める。
- 行き先のどれか1つでも `QT-BRANCH` と違えば止める。強制 push（`--force`・`--force-with-lease`・`-f`・`+refspec`）は常に止める。
- `QT-PR: none` では、同じセッションで `git pull --rebase` を走らせるまで push を止める。

## Claude Code のセッション内での例外

Worker Mod は Claude Code のセッションに直接届いた人の発言（`composer` または `bridge`）だけを調べる。`main` への明示的な push 指示を検出した後の 1 時間は、`main` を許可する。強制 push や別のブランチへの許可には使えない。判定は `mods/worker/src/worker.ts` の `mainPushGrantedUntil` にある。

MCP で作業先を指定する場合は [起動時の作業ブランチ](mcp-events.md#起動時の作業ブランチ) と実行中の `control_worker_run` を使う。
