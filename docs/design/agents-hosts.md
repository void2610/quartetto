# エージェントとホスト

Worker のもとになるものは「誰が考えて手を動かすか（エージェント）」と「どこで動くか（ホスト）」の 2 つで、Hub はこの 2 つを別々の表に持つ。エージェントとホストの組の行は持たず、組めるかは両者のラベルから計算する。エージェントかホストを 1 つ足すときに書くのはその 1 行だけで、ほかの行も決まりも書き直さない。

`AGENT_CATALOG` の `executable` はホストが検出する CLI の名前と初期登録の `tool:` 条件を決める。ブラウザ型の初期登録は操作先の `control_host` と実行先に必要な `reach:ssh` を分ける。契約ごとの測定先は `usage.measuredBy` が指すアダプターに限る。起動方法が複数あっても同じ契約の使用量は一度だけ取得する。

## 働き方を追加する場所

`packages/core/src/pure/agent-catalog.ts` の `AGENT_CATALOG` が設定の鍵、表示名、ロゴ、操作能力、使用量の測定先を定義する。上限時の引き継ぎ先は各環境の `operations.limit_handoffs` が決める。Hub の入力検査、Conductor が候補に付ける `operations`、Console が示す操作はこの定義を参照する。ホストとの組み合わせには登録ごとの `needs` と `abilities` を使う。提供元の URL とモデルだけが異なる API は同じ働き方の別の登録で表せる。

起動や通信の実装は Conductor のアダプターに置く。新しい起動方式では定義とアダプターを登録する。旧Claudeクラウドは新規起動の対象外。過去のホスト・lease は履歴として保持する。現行のローカルClaude／Claude CLI は対象のまま。

## 表

### agents

| 列 | 意味 |
|---|---|
| `kind` | 働き方。`conductor`・`claude`・`claude-api`・`muse`・`antigravity`・`codex`。アダプターは種類ごとに 1 つ |
| `pool_id` | 使用量の枠。Conductor と Claude は Claude の契約枠を分け合う |
| `needs` | ホストに必要な機能（ラベル）。`claude` は `tool:claude`、`claude-api` は `tool:claude` と `os:macos`（鍵の条件は提供先が持つ）、Muse は `reach:ssh`、`codex` は `tool:codex`（ホスト情報の報告が CLI の有無で付ける） |
| `abilities` | できること（ラベル）。`see:image`（画像を見る）・`out:artifact`（Artifact を出す）など |
| `max_concurrency` | エージェントが同時に持てる Worker の数。上限なしは `null` |
| `config` | 働き方ごとの設定（下の表）。秘密は値でなくありかで持つ |

| `kind` | `config` の必須の鍵 |
|---|---|
| `conductor` | `relay_host`（Conductor がいま動いているホスト。起こし直しで変わる） |
| `claude` | なし |
| `claude-api` | `cli_path` だけ。提供元の違いは providers の行が持つ |
| `muse` | `control_host`（Muse を操作するブラウザが動くホスト） |
| `antigravity` | `cli_path`・`model`（`null` なら CLI の既定のモデル） |
| `codex` | `cli_path`・`model`（`null` なら既定の `gpt-6.2-sol`。ホストの `~/.codex/config.toml` は書き換えず `-m` で渡す） |

### hosts

| 列 | 意味 |
|---|---|
| `start` | 起こし方。`relay` は中継の ssh でコマンドを走らせる、`container` は作業ごとにコンテナを作る |
| `labels` | ホストが提供する機能（ラベル）。OS（`os:`）・入っている物（`tool:unity` など）・`tool:claude`・`reach:ssh`（外のエージェントが中継の ssh で入れる）。ホスト情報の報告が書き、`PUT /v1/hosts/:id` では受けない |
| `labels_reported_at` | ホスト情報の報告がラベルを書いた時刻 |
| `max_concurrency` | エージェントをまたいで同時に動かせる数 |
| `one_lease_per_project` | 1 台で同じプロジェクトを同時に 1 つだけ動かすか |
| `access_policy` | 外から入るエージェント（Muse）に許す使い方。許していなければ `null` |
| `config` | つながり。`relay` は `ssh_host`・`platform`・`repo_root`（ほかに `ssh_user`・`ssh_host_key`）、`container` は `environment_id` |

人が書くのは、使う／使わない・同時に動かせる数・許す使い方・つながりだけ。

### providers

Claude API エージェントは 1 つだけ置き、Anthropic 本体・Token Harbor・OpenRouter・Z.AI のような API 提供元は providers の表に 1 行ずつ載せる。Console の担当名には lease の `provider_id` で引いた提供先の名前を使い、提供先が分からないときだけエージェントの名前を出す。登録名が「Claude API（OpenRouter）」のようにエージェント名と提供先名を併記している場合、タスクでは「OpenRouter」と表示する。アダプターは claude-api のものを共通で使い、Worker を起こすときに使うになっている提供先を優先の順に選ぶ。選んだ提供先は `leases.provider_id` に残す。

提供先の選択にはエージェントの登録 ID を使わない。カタログの `profile.model` が `api` なら、Hub は提供先とその鍵があるホストを候補にし、Console は同じカードに契約の利用状況と提供先を並べる。対象は Claude API 互換のみで、Codex と agy は各 CLI の認証を使う。

| 列 | 意味 |
|---|---|
| `pool_id` | 使用量の枠。Anthropic のクレジットと無料の提供元は別の財布なので、提供先ごとに持つ（`null` 可） |
| `base_url` | つなぐ先。`null` は Anthropic 本体。あれば Worker の claude に `ANTHROPIC_BASE_URL` として渡す |
| `auth_env` | 鍵を渡す環境変数。`ANTHROPIC_API_KEY` か `ANTHROPIC_AUTH_TOKEN` |
| `api_key_file` | 鍵のファイルの名前（値は持たない）。組めるホストは、その鍵のラベル（claude-sdk-chat の設定なら `key:anthropic-api`、鍵の置き場のファイルなら `key:<ファイル名>`）を持つ台 |
| `model` | 提供元のモデル。`base_url` がある行では必須。`null` は work_kind の別名で決まる |
| `max_concurrency` | 提供先が同時に持てる Worker の数。上限なしは `null` |
| `enabled`・`sort_order` | 使う／使わないと優先の順。候補の並びはエージェントの優先の順、次に提供先の優先の順、次にホストの優先の順 |

提供先の枠の停止・枠の上限・同時に動かせる数は、エージェントのものと同じように候補の理由（`pool_paused`・`capacity_exceeded`・`provider_disabled`）として効かせる。429 で止まったときに次の提供先へ自動で切り替えることはしない（`usage_limited` として起こしに出す）。

## エージェントとホストの選び方と操作

`packages/core/src/pure/worker-profile.ts` の `resolveAdapterKind` がエージェントとホストの起動方式からアダプターを決める。配置条件は各行のラベルで表し、途中送信・中断・再利用・承認・成果物の公開といった操作の制約は `WORKER_PROFILES` に置く。準備や後片付け、Console の中断表示はこの定義を参照する。

- Anthropic 互換の提供元で接続先・モデル・認証方法だけが違う場合は providers の行で表す。提供元ごとの分岐は要らない。
- 新しい非対話 CLI は `HeadlessCliSpec` に固有のコマンドとイベントの解釈を書く。起動、再開、行単位の JSON 読み取り、完了と失敗の扱いは `cli-common.ts` が担う。
- 新しい実行方式は `AgentKind` と登録時の設定定義に加える。操作の定義とアダプターの登録は `WorkerKind` で網羅性を検査する。エージェントとホストのどちらから設定を読むかは登録時のキー定義で決まる。

### 候補に表示する操作

`qt_candidates` の各候補には `operations` がある。実行中にも指示を送るなら `send: midway`、作業が終わってから同じ Worker に次を渡すなら `reuse: true`、Artifact を直接出すなら `publish: true` を選ぶ。`model_source` は作業種別による選択（`work_kind`）、提供先の行の設定（`config`）、指定なし（`none`）のいずれか。提供先の行がモデルを指定していればその名前も返す。対応するアダプターがない候補では `operations` は null になる。候補の順序には使わない。配置条件の `send:midway` は `operations.send` と同じ定義から決まり、エージェントやホストのラベルに手入力する必要はない。

## Worker のモデル

`external_ref.model` はエージェントが選んだモデルを示す。Claude の起動では明示したモデルか作業種別に対応する別名を使う。互換 API では起動時も再割り当て時も提供先の行の `model` が優先される。既存の Claude セッションに次の指示を送るときはモデルを切り替えられないため、作業種別だけを更新し、起動時のモデルを引き継ぐ。

## ホスト情報の報告

ホストの中継のエージェント（`tools/relay-agent`）は、Hub につなぐたびにホストの OS と入っている物を調べ、`POST /v1/relay/:host/report`（そのホストの中継の鍵で認証）で送る。Hub はそのホストの行の `labels`・`labels_reported_at`・見つけた物の置き場所（`GET /v1/hosts` の `tools`）を書き換える。ホストの行は人が作るので、行の無いホスト情報の報告は 404 で断る。

| 調べるもの | macOS | WSL |
|---|---|---|
| OS | `os:macos` | `os:linux` と `os:windows`（`/proc/version` に microsoft） |
| Unity・Unreal・Xcode | Spotlight でバンドル ID から `.app` を探す（ソースからビルドした Unreal も見つかる） | Windows のドライブの下を決まった深さで探す（`Program Files` の Unity Hub・Epic Games と、ドライブ直下の `*/Engine/Binaries/Win64/UnrealEditor.exe`）。Unity Hub で置き場所を変えた Editor は、Hub の設定（`AppData/Roaming/UnityHub/secondaryInstallPath.json`）の置き場所の下を探す |
| `claude`・`agy`・`codex` | 中継のエージェントの PATH と、よく置く場所（`~/.local/bin`・`/opt/homebrew/bin`・nix のプロファイルなど）の実行ファイル | 同じ |

見つけた物は `tool:<名前>` のラベルにし、中継のエージェントが動いているホストには `reach:ssh` を付ける。鍵は `key:<名前>` のラベルにする。claude-sdk-chat の設定（`~/.config/claude-sdk-chat/config.json`）に API キーがあるホストには `key:anthropic-api` を付け、鍵の置き場（`~/.config/quartetto/providers/` と互換用の `keys/`）のファイルごとに `key:<ファイル名>` を付ける（ファイル名はラベルの形に合う小文字の名前だけ。鍵は有無だけを見て、値は報告に載せない）。

提供先を 1 つ足すのは、鍵のファイルと提供先の行だけにする。

端末鍵の用途名（`hub`、`relay`、`runner`、`request`）、管理鍵の `admin` と設定ファイル名は、提供先の鍵として登録・報告・使用できない。名前だけを指定したときは `providers/` を優先し、ファイルがない場合だけ `keys/` を参照する。明示したパスはそのまま使う。

1. ホストの `~/.config/quartetto/providers/<名前>` に、提供元の鍵そのものを書いたファイルを置く（次のホスト情報の報告で `key:<名前>` が付く）。
2. `PUT /v1/providers/:id` で提供先の行を 1 つ足す。`api_key_file`（鍵のファイル）・`model`（提供元のモデル）・`base_url`（提供元の接続先）と、要れば `auth_env`・`pool_id`・`max_concurrency` を書く。

`base_url` のある提供先の Worker は、継いだ Anthropic の鍵を外し、`ANTHROPIC_BASE_URL` と `auth_env` で選んだ変数の鍵、`ANTHROPIC_MODEL`・`ANTHROPIC_DEFAULT_OPUS_MODEL`・`ANTHROPIC_DEFAULT_SONNET_MODEL`・`ANTHROPIC_DEFAULT_HAIKU_MODEL` のすべてに提供先の `model`、`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` を渡して起こす（サブエージェントも同じ提供元のモデルで動く）。鍵の読み方は、`api_key_file` が claude-sdk-chat の設定なら plutil で `apiKey` を抜き、それ以外はファイルの中身を前後の空白を除いてそのまま鍵とする。提供元が 429（回数・枠の上限）を返して止まったら、今の Claude の上限と同じく `usage_limited` として起こしに出す。

## 組めるか

エージェント `a` がホスト `h` で動けるのは、`a.needs` のすべてを `h.labels` のどれかが満たすとき（`agentFitsHost`、ラベルの照合は `satisfiesAll` と同じ）。組の行を持たないので、ホストに Unreal を入れても、ホストを 1 台足しても、組める先は計算で増える。

作業の条件（`requires`）は、Worker が出すもの、つまりエージェントの `abilities` とホストの `labels` を合わせたもの（`workerLabels`）に照らす。入っている物はホスト情報の報告と同じ `tool:<名前>` で書く（`tool:unity`・`tool:unreal`・`tool:xcode`）。ホストの決まらないエージェントは、ホストを渡されなければ `abilities` だけで照らすので、ホストの物を要る作業にはホストを渡す。

## lease

lease は、タスク 1 件を、あるエージェントが、あるホストで行う。`leases.agent_id` と `leases.host_id` に両方を残す。

- プライマリは `primary_agent` に保存した Worker 1件。Console と自動割り当ては `dispatch_agents` の `is_primary` を参照する。未設定ならセカンダリの優先順位に従う。優先順位と選択を分け、切り替えたときに元の担当がセカンダリの元の順位に戻るようにする。無効にしても選択は保つ。
- 配り先の候補（`GET /v1/candidates`）は、エージェントの行を、エージェントが要るものを出す使える台ごとに開いて並べ、候補の `host_id` にその台を載せる。Claude API は提供先ごとに開き、候補の `provider_id` に提供先を載せる。台なしで動けるのは操作する場所を自分で持つエージェントだけで、その行には台なしの候補も足す。判定は種類の名前ではなく `runsWithoutHost` が、プロファイルのセッションがブラウザであることと、カタログの `config` に挙がった項目がエージェントの設定にそろっていることで決める（今は `control_host` のある Muse が当たる）。自動選択は Conductor 自身を除き、プライマリを先に試す。無効・要件不一致・一時停止・利用上限（週間分と追加分がある契約は両方を使い切ったとき）ならセカンダリを優先順に試す。同時実行数や同一プロジェクトの制約だけで埋まっていれば、別の契約を消費せず `primary_busy` とタスク ID を返す。`parallel: true` なら空いているセカンダリを使える。明示指定はその担当に限定し、既存の停止・同時実行制限に従う。候補の `wait_for` と `recommended_agent_id` は取得時と同じ判定を使う。
- `POST /v1/leases` で担当を指定するときは `agent_id` を渡す。`provider_id` だけを渡した場合は提供先を使える種類から担当を選ぶ。提供先を指定できない種類と `provider_id` の組み合わせは受け付けない。
- lease を取れるのは、エージェント・提供先・枠の決まりに加えて、次のすべてを満たすとき。取れなければ理由を 409 で返し、候補（`GET /v1/candidates`）の `reason` にも同じ理由を出す。
  - エージェントが使うになっていて（`agent_disabled`）、そのエージェントの active な lease が `max_concurrency` より少ない（`capacity_exceeded` の `details.agent`）。
  - 台が使うになっていて（`host_disabled`）、その台の active な lease が `max_concurrency` より少なく（`capacity_exceeded` の `details.host`）、`one_lease_per_project` なら同じプロジェクトの active な lease が無い（`project_busy` の `details.host_id`）。台の数はエージェントをまたいで数える。
  - Conductor の作業の lease は台で新しく何も起こさないので、台の空きにも同じプロジェクトにも数えず、台の決まりも受けない。
- `POST /v1/leases` に `agent_id` と一緒に `host_id` を渡すと、台が使うになっていて、エージェント（と提供先の鍵）がホストに必要な機能を台が出すときだけ、その台を lease に残す。合わなければ 409 `requirements_unmet`、台を使わないにしていれば 409 `host_disabled`。台の要るエージェントに `host_id` を渡さなければ、条件を満たす組める台を並び順に試す。台なしで動ける Muse は、台を渡されなければ台なしで照らす。
- Conductor は、台に入る作業を渡すとき `qt_exec_start` の `agent_id`と `host_id` で台を渡す。Muse の指示書には、その台だけに入ってよいことと、台の `access_policy` を書く（`access_policy` が `null` なら人の Mac に入らないと書く）。`qt_exec_assign` は前の lease と同じ台で続ける。
- `GET /v1/agents`・`GET /v1/hosts` の `active` は、そのエージェント・台の active な lease の数。
- 利用上限に達したときの引き継ぎ先は `connection.json` の `operations.limit_handoffs` で指定する。たとえば `{"antigravity":"muse"}` は Antigravity の作業を同じホストの Muse へ渡すよう Conductor に促す。指定がない場合は引き継ぎ先を固定しない。通常の割り当て優先順位は Hub が管理する。

## ホストとエージェントの表から引くもの

- アダプターは lease のエージェントの種類で選ぶ（`claude` はホストの `start` が `container` ならコンテナ、`relay` なら中継の ssh で起こす）。アダプターが読むつながり（`ssh_host`・`platform`・`repo_root`・`environment_id`）は lease のホストの行から、エージェントの設定（`api_key_file`・`cli_path`・`model`・`base_url`・`auth_env`）はエージェントの行から引く（`workerConfigString`・`workerConfigOptional`）。Muse のつながりは、入るホストではなく `control_host` のホストから引く。
- SSH の証明書（`POST /v1/ssh/cert`）の principal は、渡されたホストの行の `config.ssh_user`。行の無いホストは 404。
- Muse の鍵が入り先を取る `GET /v1/muse/hosts` は、`start` が `relay` のホストのうち `ssh_user`・`ssh_host_key` を持つものを、鍵に許したホストだけ返す。
- Conductor の見回り（ホストの稼働状況・Worker の常駐の片付け・GitHub の認証・Unity の膨らみ）と SSH の設定は、ホストの表から引く。Claude の常駐を見るのは `tool:claude` の付いた使える中継のホスト、Muse のサブチャットを片付ける先は Muse のエージェントの `control_host` のホスト。
- Conductor の起こし直しと Console の起動・終了の頼み先は、kind が `conductor` のエージェントの `config.relay_host`。
- どれも使わないにしたホスト・行を外さない。使わないにするのは配り先から外すためで、ホストへ入る道は残す。

## API

- `GET /v1/agents`・`GET /v1/agents/:id`・`PUT /v1/agents/:id`（行をまるごと置き換える）・`PATCH /v1/agents/:id`（`sort_order` だけ）
- `GET /v1/providers`・`GET /v1/providers/:id`・`PUT /v1/providers/:id`（行をまるごと置き換える）・`PATCH /v1/providers/:id`（`sort_order` だけ）
- `GET /v1/hosts`・`GET /v1/hosts/:id`・`PUT /v1/hosts/:id`（`labels` は残す）・`PATCH /v1/hosts/:id`（`sort_order` だけ）

欠けた `config` の鍵は 400 `validation_failed` の `details.missing` に名前で返す（[registration.md](registration.md) と同じ）。

## Worker の復旧

待機中の照会を省くか、停滞した作業に送る文、応答エラーの再試行はアダプターの `recovery` で選ぶ。復旧処理を持つ担当だけが `RecoveryPolicy` を登録する。エージェントの種類が読めないときは再試行の送信をせず、状態の照会を続ける。モデルの表示は候補と同じ workerOperations から得る。契約枠を測る種類、標準の枠 ID、測定周期は `AGENT_CATALOG` の `usage` で宣言する。Conductor の `adapters/registry.ts` は実行アダプターの生成関数と使用量の読み取り関数を同じ行に登録する。カタログで測定対象に含めた種類には読み取り関数が必須で、欠けると型検査で検出する。測定値は `UsageWindow` にそろえ、測定に失敗した場合は最後に取得できた値を残す。

Conductor は初回の起動判定に備えて Claude の使用量を Hub から復元する。起動時の読み取りと最初の Worker の起動が重なれば同じ取得結果を使う。リセットを過ぎた期間は起動制限に含めず、前回値は比較用に残す。復元は測定周期に数えない。自動停止の期限は保存済みの `usage_paused_until` と比較し、設定・変更・解除を保存できたときだけ比較元を更新する。同じ期限で使用量も変わらない場合は、更新の途絶を検出するための定期報告まで書き込みを省く。

初回の測定に失敗しても契約を登録し、使用量は未計測のままにする。失敗通知に含む契約の初期値は新規作成にだけ使い、再送時に手動停止や容量を上書きしない。連続して取得に失敗した最初の時刻を `usage_failed_at` に、直近の理由を `usage_failure` に保存する。CLI の出力や例外文にはアカウント情報が含まれうるため、Hub が受け取る理由は `USAGE_FAILURES` の分類に限る。失敗時に使用量や停止期限を上書きすると、上限に達していた枠を誤って使うおそれがある。次に取得できたら同じ使用率でも報告し、Hub は測定値と失敗状態を同時に更新する。

`usage-scheduler.ts` は契約ごとに測定周期と実行中の状態を管理する。応答が遅い契約を待たずにほかの測定を進める。前回値と Hub への保存は `usage-store.ts`、上限通知と再送は `usage-notification.ts` が扱う。

`usage-policy.ts` は測定値と前回の状態から、枠の停止・解除、使用量を無視する指示の適用、Conductor に伝える配分方針を決める。Conductor と契約枠を共有する Claude だけが自動停止の対象。Conductor の `qt_exec_start` と `qt_candidates` は自動割り当てから共有枠を除く。共有枠を使うときは担当を明示し、`claude_reason` を添える。新規起動の制限（G-15）と自動停止は同じ期限で使用量の例外を判定する。例外が有効でも Claude を選ぶ理由（G-17）は必要。上限到達時の応答不能の通知は実測値に従う。ほかの契約の使用率は表示用で、手動の停止期限を変更しない。

## 空き判定と取得

手動の停止期限は `pools.paused_until`、使用量による停止期限は `usage_paused_until` に保存する。解除は対象の列だけを空にする。候補・取得・Console・集計が読む `pool_state.paused_until` は両者の遅い方。API の読み取りでは実効期限とともに `manual_paused_until` と `usage_paused_until` で内訳を返す。

契約枠の紐付けは明示した `pool_id` を優先し、空ならエージェント定義の標準の枠を使う。候補・取得・使用数の SQL は同じカタログから標準の枠を引く。対応する枠が未登録なら上限・停止は適用されない。提供先の枠はエージェントの枠と独立して判定する。

`lease-capacity.ts` はエージェント、提供先、プール、ホストの上限とプロジェクトの重複を同じ SQL で判定する。候補は対象の組をまとめて照会する。候補を読んだ後に他の Worker が始まるため、取得時は同じ条件を INSERT の中で評価する。取得できなければその時点の状態から理由を返す。

## Codex のエージェント

Codex はエージェントの1行で足す。ホストとは別に定義し、組めるかはホストの `tool:codex` ラベル（CLI が入っているホストにホスト情報の報告が付ける）との計算で決まる。組ごとの行は作らない。

1. 枠の1行: `PUT /v1/pools/chatgpt-subscription`（`capacity`・`paused_until` は `null`。使用率は自動計測し、停止は手動で指定する）。
2. エージェントの1行: `qt_agent_put` で `codex` を登録する。`kind: codex`・`pool_id: chatgpt-subscription`・`needs: ["tool:codex"]`・`abilities: ["coding"]`（`send:midway`・`out:artifact` は付けない）・`config: {cli_path: "codex", model: null}`・`enabled`・`sort_order` は並びの中の置き場所。

Conductor は5分ごとに自身のホストで登録済みの `cli_path` から `codex app-server` を起動し、[アカウントの利用上限](https://developers.openai.com/codex/app-server/) を `account/rateLimits/read` で読む。同じ ChatGPT アカウントを使うホスト間で一つの契約枠を共有する想定。測定ホストには Python 3 と ChatGPT にログインした Codex CLI が必要。対象は `codex` の枠で、期間は `windowDurationMins` から判定する。週間枠だけの契約もある。取得に失敗した場合は前回の値と測定時刻を維持する。リソース画面のメーターはこの枠の使用率とリセット時刻を表示する。

起こし方は `codex exec -C <作業フォルダ> -m <モデル> -s workspace-write --add-dir <git dir> -c sandbox_workspace_write.network_access=true -c approval_policy="never" --json -o <最後の返事のファイル>` の非対話実行で、指示書は標準入力で渡す。`--add-dir` は sandbox が読み取り専用にする `.git` へ書き込むためで、整理役の lease ではトークンの入ったタスクごとのフォルダ（`~/.local/share/quartetto/organizer-tokens/<タスクの ID>`）も同じ形で足し、状態フォルダ全体は足さない。`network_access` は push と依存の取得のため。台の作業フォルダで動くので、準備と後片付けは claude-local と同じ段（別の clone・書きかけの退避・未 push の確認・一体プロセス）を通る。セッションを残すので、終わった後の続きは `codex exec resume <セッション ID> -m <モデル> -c sandbox_mode="workspace-write" -c sandbox_workspace_write.network_access=true -c approval_policy="never" --json -o <最後の返事のファイル>` で送れる。resume は `-s` と `--add-dir` を受け付けず、書き込める範囲は初回の実行を引き継ぐ。
