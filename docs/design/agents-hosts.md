# エージェントとホスト

Quartetto は、AI の実行方法と、使えるマシンを別々に登録する。たとえば 2 台の Mac で同じ Codex の契約を使う場合、ホストは 2 件、Codex の設定と利用枠は各 1 件でよい。3 台目を追加しても、端末ごとに AI の定義を作り直す必要はない。

ここでの **エージェント** は Hub の `agents` に登録する実行用の設定を指す。人と話す Dot や Duet などは [クライアントとして接続](../clients.md) する。どのクライアントから依頼しても、同じ Hub がマシンや AI の空きと制約を確認する。

## リソースと割り当て

| 登録 | 決めること | 例 |
| --- | --- | --- |
| `hosts` | どこで実行できるか | 端末 ID、OS、使える CLI、作業ディレクトリ、同時実行数 |
| `agents` | 何を使って実行するか | `kind: codex`、必要な `tool:codex`、提供する `coding` |
| `providers` | どの API とモデルに接続するか | Claude 互換 API の接続先、モデル、鍵の参照 |
| `pools` | どの契約枠を共有するか | 利用量、同時実行数、停止期限 |
| `leases` | どのタスクを誰が引き受けたか | タスク、実行用のエージェント、作業ホスト、返却の記録 |

`kind` は実行方式、`agent_id` は登録した設定の ID。通常の MCP 起動では `kind` を指定する。`host_id` を指定した依頼は [そのマシンだけを候補にする](mcp-events.md#指定した端末でだけ起動する)。Muse の `control_host` はブラウザを操作する端末で、ファイルを扱う作業ホストとは別に選べる。

## 実行方法を追加する場所

[`AGENT_CATALOG`](../../packages/core/src/pure/agent-catalog.ts) が設定の鍵、表示名、ロゴ、Runner 用のアダプター、操作能力、使用量の測定先を定義する。Hub の入力検査と候補、Console の表示、Runner の起動処理がこの定義を参照する。

`AGENT_CATALOG` の `executable` はホストが検出する CLI の名前と初期登録の `tool:` 条件を決める。ブラウザ型の初期登録は操作先の `control_host` と実行先に必要な `reach:ssh` を分ける。契約ごとの測定先は `usage.measuredBy` が指すアダプターに限る。起動方法が複数あっても同じ契約の使用量は一度だけ取得する。

新しい起動方法はカタログと [Runner 側のアダプター](../../apps/runner/src/adapters/registry.ts) に追加する。MCP で依頼する対話相手を替えるときに、アダプターを追加する必要はない。

## 表

### agents

| 列 | 意味 |
|---|---|
| `kind` | `claude`・`claude-api`・`muse`・`antigravity`・`codex` |
| `pool_id` | 使用量の枠。例として Claude Code の契約枠は複数の端末で共有できる |
| `needs` | ホストに必要な機能。初期登録時は `claude` と `claude-api` が `tool:claude`、Muse は `reach:ssh`、`codex` は `tool:codex`。API 鍵の条件は提供先が持つ |
| `abilities` | できること（ラベル）。`see:image`（画像を見る）・`out:artifact`（Artifact を出す）など |
| `max_concurrency` | エージェントが同時に持てる Worker の数。上限なしは `null` |
| `config` | 働き方ごとの設定（下の表）。秘密は値でなくありかで持つ |

| `kind` | `config` の必須の鍵 |
|---|---|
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

Runner は [`runnerAdapterKind`](../../packages/core/src/pure/worker-profile.ts) で実行用のアダプターを選ぶ。たとえば `kind: claude` は `claude-cli` になる。配置条件は各行のラベルで表し、途中送信・中断・再利用・承認・成果物の公開といった操作の制約は `WORKER_PROFILES` に置く。準備や後片付け、Console の中断表示はこの定義を参照する。

- Anthropic 互換の提供元で接続先・モデル・認証方法だけが違う場合は providers の行で表す。提供元ごとの分岐は要らない。
- 新しい非対話 CLI は `HeadlessCliSpec` に固有のコマンドとイベントの解釈を書く。起動、再開、行単位の JSON 読み取り、完了と失敗の扱いは `cli-common.ts` が担う。
- 新しい実行方式は `AgentKind` と登録時の設定定義に加える。操作の定義とアダプターの登録は `WorkerKind` で網羅性を検査する。エージェントとホストのどちらから設定を読むかは登録時のキー定義で決まる。

### Runner が提供する操作

| `kind` | 作業中の追加指示 | `interrupt` | 別タスクで会話を再利用 |
| --- | --- | --- | --- |
| `claude` · `claude-api` | 可 | 不可 | 可 |
| `codex` · `antigravity` | 可 | 不可 | 可 |
| `muse` | 可 | 可 | 不可 |

この表は `runnerProfile(kind)` の宣言。起動した CLI の対応状況や入力の状態によっては、[追加指示](worker-instructions.md) をターン終了後に渡す。`interrupt` は `running` または `held` の対象で使える。終了を依頼する `cancel` と区別する。MCP では [接続ごとに公開された操作](mcp-events.md#runner-の作業操作) も確認する。

## Worker のモデル

`external_ref.model` はエージェントが選んだモデルを示す。Claude の起動では明示したモデルか作業種別に対応する別名を使う。互換 API では起動時も再割り当て時も提供先の行の `model` が優先される。既存の Claude セッションに次の指示を送るときはモデルを切り替えられないため、作業種別だけを更新し、起動時のモデルを引き継ぐ。

## ホスト情報の報告

ホストの中継のエージェント（`tools/relay-agent`）は、Hub につなぐたびにホストの OS と入っている物を調べ、`POST /v1/relay/:host/report`（そのホストの中継の鍵で認証）で送る。Hub はそのホストの行の `labels`・`labels_reported_at`・見つけた物の置き場所（`GET /v1/hosts` の `tools`）・探したのに見つからなかった物とその理由（`tool_notes`）を書き換える。ホストの行は人が作るので、行の無いホスト情報の報告は 404 で断る。

| 調べるもの | macOS | WSL |
|---|---|---|
| OS | `os:macos` | `os:linux` と `os:windows`（`/proc/version` に microsoft） |
| Unity・Unreal・Xcode | Spotlight でバンドル ID から `.app` を探す（ソースからビルドした Unreal も見つかる） | Windows のドライブの下を決まった深さで探す（`Program Files` の Unity Hub・Epic Games と、ドライブ直下の `*/Engine/Binaries/Win64/UnrealEditor.exe`）。Unity Hub で置き場所を変えた Editor は、Hub の設定（`AppData/Roaming/UnityHub/secondaryInstallPath.json`）の置き場所の下を探す |
| Unity（Spotlight に頼らない探し方） | Unity Hub の既定の置き場所（`/Applications/Unity/Hub/Editor/*/Unity.app` と `~/Applications` の下）、`/Applications/Unity/Unity.app`、Hub の設定（`~/Library/Application Support/UnityHub/secondaryInstallPath.json`）の置き場所の下。WSL でない Linux では `~/Unity/Hub/Editor/*/Editor/Unity` と `~/.config/UnityHub/secondaryInstallPath.json` | — |
| Unity（明示） | 環境変数 `QT_UNITY_PATH` に Editor のパスを `:` 区切りで書く | `;` 区切りで、Windows の書き方（`D:\Unity\...\Unity.exe`）も受ける |
| `claude`・`agy`・`codex` | 中継のエージェントの PATH と、よく置く場所（`~/.local/bin`・`/opt/homebrew/bin`・nix のプロファイルなど）の実行ファイル | 同じ |

Unity が見つからなければ、探した場所（macOS では Spotlight の失敗も）と `QT_UNITY_PATH` の案内を `tool_notes.unity` に残す。`QT_UNITY_PATH` に書いたパスが無いときは、そのパスを理由にする。

見つけた物は `tool:<名前>` のラベルにし、中継のエージェントが動いているホストには `reach:ssh` を付ける。鍵は `key:<名前>` のラベルにする。claude-sdk-chat の設定（`~/.config/claude-sdk-chat/config.json`）に API キーがあるホストには `key:anthropic-api` を付け、鍵の置き場（`~/.config/quartetto/providers/` と互換用の `keys/`）のファイルごとに `key:<ファイル名>` を付ける（ファイル名はラベルの形に合う小文字の名前だけ。鍵は有無だけを見て、値は報告に載せない）。

提供先を 1 つ足すのは、鍵のファイルと提供先の行だけにする。

端末鍵の用途名（`hub`、`relay`、`runner`、`request`）、管理鍵の `admin` と設定ファイル名は、提供先の鍵として登録・報告・使用できない。名前だけを指定したときは `providers/` を優先し、ファイルがない場合だけ `keys/` を参照する。明示したパスはそのまま使う。

1. ホストの `~/.config/quartetto/providers/<名前>` に、提供元の鍵そのものを書いたファイルを置く（次のホスト情報の報告で `key:<名前>` が付く）。
2. `PUT /v1/providers/:id` で提供先の行を 1 つ足す。`api_key_file`（鍵のファイル）・`model`（提供元のモデル）・`base_url`（提供元の接続先）と、要れば `auth_env`・`pool_id`・`max_concurrency` を書く。

`base_url` のある提供先の Worker は、継いだ Anthropic の鍵を外し、`ANTHROPIC_BASE_URL` と `auth_env` で選んだ変数の鍵、`ANTHROPIC_MODEL`・`ANTHROPIC_DEFAULT_OPUS_MODEL`・`ANTHROPIC_DEFAULT_SONNET_MODEL`・`ANTHROPIC_DEFAULT_HAIKU_MODEL` のすべてに提供先の `model`、`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` を渡して起こす（サブエージェントも同じ提供元のモデルで動く）。鍵の読み方は、`api_key_file` が claude-sdk-chat の設定なら plutil で `apiKey` を抜き、それ以外はファイルの中身を前後の空白を除いてそのまま鍵とする。提供元が 429（回数・枠の上限）を返して止まったら、今の Claude の上限と同じく `usage_limited` として起こしに出す。

## マシンが要件を満たす条件

エージェント `a` がホスト `h` で動けるのは、`a.needs` のすべてを `h.labels` のどれかが満たすとき（`agentFitsHost`、ラベルの照合は `satisfiesAll` と同じ）。組の行を持たないので、ホストに Unreal を入れても、ホストを 1 台足しても、組める先は計算で増える。

作業の条件（`requires`）は、Worker が出すもの、つまりエージェントの `abilities` とホストの `labels` を合わせたもの（`workerLabels`）に照らす。入っている物はホスト情報の報告と同じ `tool:<名前>` で書く（`tool:unity`・`tool:unreal`・`tool:xcode`）。ホストの決まらないエージェントは、ホストを渡されなければ `abilities` だけで照らすので、ホストの物を要る作業にはホストを渡す。

## lease

lease は一つのタスクに対する担当の割り当て。`leases.agent_id` に実行する設定、`leases.host_id` に作業ホストを残す。作業ホストを必要としない [Muse の実行](worker-starts.md#muse-の操作先) では `host_id` が空になることがある。

- プライマリは `primary_agent` に保存した Worker 1件。Console と自動割り当ては `dispatch_agents` の `is_primary` を参照する。未設定ならセカンダリの優先順位に従う。優先順位と選択を分け、切り替えたときに元の担当がセカンダリの元の順位に戻るようにする。無効にしても選択は保つ。
- 配り先の候補（`GET /v1/candidates`）は、エージェントの行を、エージェントが要るものを出す使える台ごとに開いて並べ、候補の `host_id` にその台を載せる。Claude API は提供先ごとに開き、候補の `provider_id` に提供先を載せる。台なしで動けるのは操作する場所を自分で持つエージェントだけで、その行には台なしの候補も足す。判定は種類の名前ではなく `runsWithoutHost` が、プロファイルのセッションがブラウザであることと、カタログの `config` に挙がった項目がエージェントの設定にそろっていることで決める（今は `control_host` のある Muse が当たる）。自動選択はプライマリを先に試す。無効・要件不一致・一時停止・利用上限（週間分と追加分がある契約は両方を使い切ったとき）ならセカンダリを優先順に試す。同時実行数や同一プロジェクトの制約だけで埋まっていれば、別の契約を消費せず `primary_busy` とタスク ID を返す。`parallel: true` なら空いているセカンダリを使える。明示指定はその担当に限定し、既存の停止・同時実行制限に従う。候補の `wait_for` と `recommended_agent_id` は取得時と同じ判定を使う。
- `POST /v1/leases` で担当を指定するときは `agent_id` を渡す。`provider_id` だけを渡した場合は提供先を使える種類から担当を選ぶ。提供先を指定できない種類と `provider_id` の組み合わせは受け付けない。
- lease を取れるのは、エージェント・提供先・枠の決まりに加えて、次のすべてを満たすとき。取れなければ理由を 409 で返し、候補（`GET /v1/candidates`）の `reason` にも同じ理由を出す。
    - エージェントが有効で、利用中の lease が `max_concurrency` より少ないこと。無効なら `agent_disabled`、上限なら `capacity_exceeded` の `details.agent` を返す。
    - ホストが有効で、すべてのエージェントを合わせた利用数が上限に達していないこと。無効なら `host_disabled`、上限なら `capacity_exceeded` の `details.host` を返す。`one_lease_per_project` のとき、同じプロジェクトの担当がいれば `project_busy` の `details.host_id` を返す。
- `POST /v1/leases` に `agent_id` と一緒に `host_id` を渡すと、ホストが有効で、エージェント（と提供先の鍵）がホストに必要な機能を台が出すときだけ、その台を lease に残す。合わなければ 409 `requirements_unmet`、ホストが無効なら 409 `host_disabled`。台の要るエージェントに `host_id` を渡さなければ、条件を満たす組める台を並び順に試す。台なしで動ける Muse は、台を渡されなければ台なしで照らす。
- `GET /v1/agents`・`GET /v1/hosts` の `active` は、そのエージェント・台の active な lease の数。

## ホストとエージェントの表から引くもの

- Runner は作業先を [ホストとプロジェクトの設定](runner-install.md#作業フォルダ) から求める。実行コマンドやモデルはエージェント、API の接続先と認証方式は [提供先の設定](self-hosting.md#claude-互換-api-の登録) を参照する。Muse の操作先は `control_host` から引く。
- SSH の証明書（`POST /v1/ssh/cert`）の principal は、渡されたホストの行の `config.ssh_user`。行の無いホストは 404。
- Muse の鍵が入り先を取る `GET /v1/muse/hosts` は、`start` が `relay` のホストのうち `ssh_user`・`ssh_host_key` を持つものを、鍵に許したホストだけ返す。
- 割り当てを無効にしてもホストの登録や接続鍵は残る。アクセス自体を終了する場合は [鍵の失効](connections.md) も確認する。

## API

- `GET /v1/agents`・`GET /v1/agents/:id`・`PUT /v1/agents/:id`（行をまるごと置き換える）・`PATCH /v1/agents/:id`（`sort_order` だけ）
- `GET /v1/providers`・`GET /v1/providers/:id`・`PUT /v1/providers/:id`（行をまるごと置き換える）・`PATCH /v1/providers/:id`（`sort_order` だけ）
- `GET /v1/hosts`・`GET /v1/hosts/:id`・`PUT /v1/hosts/:id`（`labels` は残す）・`PATCH /v1/hosts/:id`（`sort_order` だけ）

欠けた `config` の鍵は 400 `validation_failed` の `details.missing` に名前で返す（[registration.md](registration.md) と同じ）。

## Worker の復旧

Runner は依頼と担当の識別子、起動記録、CLI のプロセスまたはブラウザのスレッドを照合する。結果を確認できないまま別の実行を起動しない。復旧方法は [実行記録の確認](worker-starts.md#mac-での実行と復旧) を参照。

## 利用量の測定

[Monitor](self-hosting.md#relay-と-runner-を常駐させる) は契約ごとに利用量を取得し、Hub に記録する。

初回の測定に失敗しても契約を登録し、使用量は未計測のままにする。失敗通知に含む契約の初期値は新規作成にだけ使い、再送時に手動停止や容量を上書きしない。連続して取得に失敗した最初の時刻を `usage_failed_at` に、直近の理由を `usage_failure` に保存する。CLI の出力や例外文にはアカウント情報が含まれうるため、Hub が受け取る理由は `USAGE_FAILURES` の分類に限る。失敗時に使用量や停止期限を上書きすると、上限に達していた枠を誤って使うおそれがある。次に取得できたら同じ使用率でも報告し、Hub は測定値と失敗状態を同時に更新する。

`usage-scheduler.ts` は契約ごとに測定周期と実行中の状態を管理する。応答が遅い契約を待たずにほかの測定を進める。前回値と Hub への保存は `usage-store.ts`、上限通知と再送は `usage-notification.ts` が扱う。

`usage-policy.ts` は Claude の契約枠に対し、利用上限に達したときの自動停止と回復時の解除を判断する。その他の使用量は測定値として扱う。手動の一時停止は自動解除の対象外。Monitor は Hub 全体で同時に 1 台が担当する。

## 空き判定と取得

手動の停止期限は `pools.paused_until`、使用量による停止期限は `usage_paused_until` に保存する。解除は対象の列だけを空にする。候補・取得・Console・集計が読む `pool_state.paused_until` は両者の遅い方。API の読み取りでは実効期限とともに `manual_paused_until` と `usage_paused_until` で内訳を返す。

契約枠の紐付けは明示した `pool_id` を優先し、空ならエージェント定義の標準の枠を使う。候補・取得・使用数の SQL は同じカタログから標準の枠を引く。対応する枠が未登録なら上限・停止は適用されない。提供先の枠はエージェントの枠と独立して判定する。

`lease-capacity.ts` はエージェント、提供先、プール、ホストの上限とプロジェクトの重複を同じ SQL で判定する。候補は対象の組をまとめて照会する。候補を読んだ後に他の Worker が始まるため、取得時は同じ条件を INSERT の中で評価する。取得できなければその時点の状態から理由を返す。

## Codex のエージェント

管理端末で `./quartetto setup --agents codex` を実行すると、未登録の利用枠とエージェントが作られる。複数の端末で使う場合は [各端末の Runner を登録](runner-install.md) し、Codex CLI の認証を済ませる。ホストから `tool:codex` の報告が届くと候補に入る。

1. 利用枠は `PUT /v1/pools/chatgpt-subscription`（`capacity`・`paused_until` は `null`。使用率は自動計測し、停止は手動で指定する）。
2. エージェントは `PUT /v1/agents/codex` で `codex` を登録する。`kind: codex`・`pool_id: chatgpt-subscription`・`needs: ["tool:codex"]`・`abilities: ["coding"]`（`send:midway`・`out:artifact` は付けない）・`config: {cli_path: "codex", model: null}`・`enabled`・`sort_order` は並びの中の置き場所。

Monitor は 5 分ごとに監視ホストで登録済みの `cli_path` から `codex app-server` を起動し、[アカウントの利用上限](https://developers.openai.com/codex/app-server/) を `account/rateLimits/read` で読む。同じ ChatGPT アカウントを使うホスト間で一つの契約枠を共有する想定。測定ホストには Python 3 と ChatGPT にログインした Codex CLI が必要。対象は `codex` の枠で、期間は `windowDurationMins` から判定する。週間枠だけの契約もある。取得に失敗した場合は前回の値と測定時刻を維持する。リソース画面のメーターはこの枠の使用率とリセット時刻を表示する。

Codex は `codex app-server` でスレッドを開始し、作業フォルダとモデルを指定する。作業中の送信には実行中のターン ID を照合する。再開と指示の受領確認は [追加指示](worker-instructions.md) を参照。
