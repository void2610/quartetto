# Hub への登録の値

登録の入口は [管理端末の CLI](self-hosting.md#端末の登録)、Console、管理用の API。MCP で管理する場合は [Console 全体の権限](mcp-events.md#console-全体の操作) が別途必要になる。通常の起動依頼には、登録済みのリソースを使う。

以下では Hub の登録 API が受け取る値を示す。書き込みでは値をすべて明示させ、欠けていれば 400 `validation_failed` で断る。メッセージと `details`（`issues` または `missing`）に欠けた項目の名前を載せる。「無し」は `null` や `[]` で明示する。読む側（Runner や Mod のアダプター）も、値が無いときに補わず誤りとして扱う。

型の本体は `packages/core/src/schemas.ts`（zod）、エージェントの config の鍵は `packages/core/src/pure/worker.ts` の `WORKER_CONFIG_KEYS`。

## projects

`PUT /v1/projects/:id`は行をまるごと置き換える。`POST /v1/projects` は status を `active` で作る（新規登録の意味そのもの）。

| 項目 | 必須 | 「無し」の書き方 |
|---|---|---|
| `name` | PUT・POST | — |
| `repo` | PUT・POST | PUT では `null`（POST は `owner/name` が要る） |
| `status` | PUT | — (`active` / `archived`) |
| `config.branch_policy` | PUT・POST | — (`{mode: "pr" \| "direct", base}`) |
| `config.default_requires` | PUT・POST | `[]` |

`config` のほかの鍵（`ci_ignore_workflows`・`brief_rules`・`local` など）は付け足しの設定で、無ければその働きをしない。プロジェクトごとの決まりと軽い確かめ（文の並び）の置き場所は `config.brief_rules` の1つだけで、mod の `brief-rules` の段が指示書の末尾の「プロジェクトの決まり」の節に1回だけ載せる（docs/design/worker-lifecycle.md）。

- 表示名・アイコン・`branch_policy`・`default_requires`・`brief_rules` は、Console の[プロジェクト画面](console/README.md#プロジェクトの設定)からも変えられる。画面に無い鍵は残す。
- `branch_policy` を読む側は `requireBranchPolicy` を使い、無ければ投げる。`mode` で QT-PR（pr → open、direct → none）を、`base` で作業フォルダを戻す先と direct の報告を確かめる先を決める（[worker-branch.md](worker-branch.md)）。
- `default_requires` は `POST /v1/leases` と `GET /v1/candidates` で `requires` を渡さないときに使う。無いプロジェクトでは 400 で断る。`GET /v1/candidates` は `requires`（空の `requires=` は「条件なし」）か `project_id` のどちらかが要る。

## 初期登録

`projects`、`hosts`、`agents`、`pools`、`providers` の PUT に `If-None-Match: *` を付けると、同じ ID の行がある場合は 412 を返す。D1 の INSERT と競合時の更新判定を一文で行うため、ほかの端末と同時に初期化しても登録済みの値は残る。

## agents・hosts・providers

[AI とホスト](agents-hosts.md) は個別に登録し、組み合わせは Hub が計算する。`agents` は Worker に使う AI の実行設定を持つ。外から接続する対話エージェントの一覧はここに登録しない。どれも行をまるごと置き換え、項目はすべて必須（「無し」は `null` や `[]`）。

- `PUT /v1/agents/:id`: `kind`・`name`・`pool_id`・`needs`（台に要るラベル）・`abilities`（できること）・`max_concurrency`・`config`・`enabled`・`sort_order`（優先の順。小さいほど先）。エージェントを1つ足すのはこの1行だけで、組める台は `needs` と台の `labels` の計算で決まる。Codex は `kind: codex`・`needs: ["tool:codex"]`・`abilities: ["coding"]`・`config: {cli_path, model}`（`model` が `null` なら既定のモデル）。
- `PUT /v1/hosts/:id`: `name`・`start`（`relay` / `container`）・`max_concurrency`・`one_lease_per_project`・`access_policy`・`config`・`enabled`・`sort_order`。`labels` は台の報告が書くので受けない。
- `PUT /v1/providers/:id`: Claude API エージェントの下の API 提供先。`name`・`pool_id`・`base_url`（`null` は Anthropic 本体。あれば `model` 必須）・`auth_env`・`api_key_file`（鍵のファイルの名前。値は台の `~/.config/quartetto/providers/` に置く）・`model`・`max_concurrency`・`enabled`・`sort_order`。提供先を1つ足すのは鍵のファイルとこの1行だけ。

`config` の必須の鍵は kind ごとに [agents-hosts.md](agents-hosts.md) の表のとおり。台の `config` は `relay` なら `ssh_host`・`platform`・`repo_root`、`container` なら `environment_id`。SSH の準備（証明書の principal・known_hosts）に使う `ssh_user`・`ssh_host_key` も台の行から引く。

## pools

`PUT /v1/pools/:id`は、新しく作る pool では `capacity`（上限なしは `null`）・`paused_until`（止めていなければ `null`）・`description` が必須。既にある pool では渡した項目だけを変える。使用量の報告（監視プロセス）が `usage` と `paused_until` だけを書き、容量の設定を上書きしないため。`usage` は測った値で、作るときに無ければ未計測（`null`）。道具の `qt_pool_put` では `capacity`・`paused_until`・`description` を毎回渡す。

## memories

`POST /v1/memories` と `POST /v1/memories/:id/supersede` は `source_kind`（`human` / `system` / `external`）が必須。`source` の文字から推し量らない。

## Muse の鍵

`POST /v1/muse-keys` は `name` と `hosts` が必須。

## 補わずに残しているもの

動きを変えないもの・Hub が生成する値は、これまでどおり Hub が決める。

- Hub が生成する値: `id`、`created_at` / `updated_at`、タスク・lease の状態の初期値（作った時点の状態）、`POST /v1/projects` の id（repo 名から作る）。
- projects の `sort_order`（Console の設定の並びだけで、配る先は変えない。PUT で作った行は並びの末尾）。
- 一覧の大きさ・並び・絞り込みの既定（`limit`・`offset`・`status` の既定の絞り込みなど）。読むだけで状態を変えない。
- Worker の qt-report の `questions` / `artifacts`（無ければ空の配列として読む）。Hub への登録ではなく報告の読み取り。
- 「無し」の意味しか持たない任意の項目：タスクの `project_id` / `parent_id` / `notes` / `data`、イベントの `payload`、artifact の `state` / `data`、lease の `task_id`・返却の `reason`。
- D1 の projects の列の DEFAULT（`config`・`status`・`capabilities`・`enabled`）。子の表から参照される親の表は D1 で作り直せないため残す。Hub の INSERT はこれらの列をすべて明示するので、DEFAULT が効くことはない。
