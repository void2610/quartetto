# Hub への登録の値

Hub を呼ぶのは AI だけなので、Hub は動きを変える値を補わない。書き込みでは値をすべて明示させ、欠けていれば 400 `validation_failed` で断る。メッセージと `details`（`issues` または `missing`）に欠けた項目の名前を載せる。「無し」は `null` や `[]` で明示する。読む側（アダプター・mod）も、値が無いときに補わず誤りとして扱う。

型の本体は `packages/core/src/schemas.ts`（zod）と `packages/core/src/pure/json-schemas.ts`（道具の引数）、executor の config の鍵は `packages/core/src/pure/executor.ts` の `EXECUTOR_CONFIG_KEYS`。

## projects

`PUT /v1/projects/:id`（`qt_project_put`）は行をまるごと置き換える。`POST /v1/projects` は status を `active` で作る（新規登録の意味そのもの）。

| 項目 | 必須 | 「無し」の書き方 |
|---|---|---|
| `name` | PUT・POST | — |
| `repo` | PUT・POST | PUT では `null`（POST は `owner/name` が要る） |
| `status` | PUT | — (`active` / `archived`) |
| `config.branch_policy` | PUT・POST | — (`{mode: "pr" \| "direct", base}`) |
| `config.default_requires` | PUT・POST | `[]` |

`config` のほかの鍵（`ci_ignore_workflows`・`brief_rules`・`local` など）は付け足しの設定で、無ければその働きをしない。プロジェクトごとの決まりと軽い確かめ（文の並び）の置き場所は `config.brief_rules` の1つだけで、mod の `brief-rules` の段が指示書の末尾の「プロジェクトの決まり」の節に1回だけ載せる（docs/design/worker-lifecycle.md）。

- `branch_policy` を読む側は `requireBranchPolicy` を使い、無ければ投げる。`mode` で QT-PR（pr → open、direct → none）を、`base` で作業フォルダを戻す先と direct の報告を確かめる先を決める（[worker-branch.md](worker-branch.md)）。
- `default_requires` は `POST /v1/leases` と `GET /v1/candidates` で `requires` を渡さないときに使う。無いプロジェクトでは 400 で断る。`GET /v1/candidates` は `requires`（空の `requires=` は「条件なし」）か `project_id` のどちらかが要る。

## executors

`PUT /v1/executors/:id`（`qt_executor_put`）は行をまるごと置き換える。`kind`・`name`・`pool_id`（無しは `null`）・`capabilities`（無しは `[]`）・`max_concurrency`（上限なしは `null`）・`config`・`enabled`・`sort_order`（優先の順。小さいほど先に配る）がすべて必須。知らない `kind` は断る。

Console の実行先の設定（`/api/executors/:id/settings`）は `enabled` と `max_concurrency`（上限なしは `null`）の両方が必須で、変えない項目もいまの値で送る。優先の順の保存（`/api/executors/reorder`）は、すべての実行先をちょうど1回ずつ並べさせ、抜け・知らない id・重なりは断る（抜けた実行先の順を前のまま残さない）。

`config` の鍵は kind ごとに必須：

| kind | 鍵 |
|---|---|
| どれも | `one_lease_per_project`（真偽値。true なら同じプロジェクトの lease を同時に1つまで） |
| claude-local | `ssh_host`・`platform`（`darwin` / `linux`）・`repo_root`（作業フォルダの親。`projects.config.local` があればそちらが先） |
| claude-cloud | `environment_id` |
| muse | `ssh_host`・`repo_root`・`mac_access`（許していなければ `null`） |
| codex・antigravity | `ssh_host`・`repo_root`・`cli_path`・`model`（指定しないなら `null`） |
| claude-api | `ssh_host`・`platform`（`darwin`）・`repo_root`・`cli_path`（`~/` から書ける）・`api_key_file`（claude-sdk-chat の設定 `{"apiKey": …}` か、鍵そのものを書いたファイル）・`model`（`null` なら work_kind で決まる）。提供元の行はエージェントの行に `base_url`・`auth_env` を足す（[agents-hosts.md](agents-hosts.md)） |
| conductor | `relay_host`（Conductor が動く台の中継名。止まったとき Hub がその中継エージェントに起こし直させる） |

SSH の準備（証明書の principal・known_hosts）に使う `ssh_user`・`ssh_host_key` は、実行先でなく台の行（[agents-hosts.md](agents-hosts.md)）から引く。

## pools

`PUT /v1/pools/:id`（`qt_pool_put`）は、新しく作る pool では `capacity`（上限なしは `null`）・`paused_until`（止めていなければ `null`）・`description` が必須。既にある pool では渡した項目だけを変える。使用量の報告（mod の見回り）が `usage` と `paused_until` だけを書き、容量の設定を上書きしないため。`usage` は測った値で、作るときに無ければ未計測（`null`）。道具の `qt_pool_put` では `capacity`・`paused_until`・`description` を毎回渡す。

## memories

`POST /v1/memories` と `POST /v1/memories/:id/supersede` は `source_kind`（`human` / `system` / `external`）が必須。`source` の文字から推し量らない。

## Muse の鍵

`POST /v1/muse-keys` は `name` と `hosts` が必須。

## 補わずに残しているもの

動きを変えないもの・Hub が生成する値は、これまでどおり Hub が決める。

- Hub が生成する値: `id`、`created_at` / `updated_at`、タスク・lease・agenda・見直しの状態の初期値（作った時点の状態）、`POST /v1/projects` の id（repo 名から作る）。
- projects の `sort_order`（Console の並びだけで、配る先は変えない。PUT で作った行は並びの末尾）。
- 一覧の大きさ・並び・絞り込みの既定（`limit`・`offset`・`status` の既定の絞り込みなど）。読むだけで状態を変えない。
- Worker の qt-report の `questions` / `artifacts`（無ければ空の配列として読む）。Hub への登録ではなく報告の読み取り。
- 「無し」の意味しか持たない任意の項目：タスクの `project_id` / `parent_id` / `notes` / `data`、イベントの `payload`、artifact の `state` / `data`、agenda の `ref` / `due_at`、lease の `task_id`・返却の `reason`、記憶の `utterance_id` / `quote`、journal の `refs`。
- D1 の projects・executors の列の DEFAULT（`config`・`status`・`capabilities`・`enabled`）。子の表から参照される親の表は D1 で作り直せないため残す。Hub の INSERT はこれらの列をすべて明示するので、DEFAULT が効くことはない。memories の DEFAULT は 0023 で外した。
