# Quartetto Hub の MCP

Dot や Duet など、MCP を使える対話エージェントは同じ Hub に接続できる。何を依頼するか、通知を受けてどう動くかはクライアントが決める。Hub は依頼と割り当てを記録し、端末の Runner が Worker を実行・監視する。[接続と依頼の例](../clients.md) · [設計の経緯](https://github.com/void2610/quartetto/issues/3)

| 目的 | ツールと仕様 |
| --- | --- |
| 接続を用意する | [認証と権限](#本番の公開口と権限) · [状態と成果物の種類だけを読む](#状態と成果物の種別に限定した接続先) |
| 作業を探す、タスクを登録する | [タスクの読み取り](#タスクの読み取り) · [作成・名称変更](#タスクの作成名称変更) |
| Worker に依頼する | [新しい依頼](#worker-の起動と照会) · [登録済みのタスクと会話の再利用](#既存タスクへの起動) · [実行端末の指定](#指定した端末でだけ起動する) |
| 進捗と結果を調べる、指示を追加する、停止する | [Runner の作業操作](#runner-の作業操作) · [質問への回答](#入力待ちの質問に答える) · [PR と成果の照会](#pr-と成果の照会) |
| 完了、停滞、定期イベントを受け取る | [通知](#通知) · [通常のツールから購読する](#イベント購読に対応していないクライアント) |
| マシンや AI の登録を管理する | [Console 全体の操作](#console-全体の操作) |
| 公開と動作確認をする | [検収・導入手順](#検収導入手順) |

MCP の公開範囲は製品名で決まらない。同じクライアントでも、接続先と認証した主体によって利用できるプロジェクトやツールが異なる。

## 本番の公開口と権限

- `MCP_ENABLED=1` を設定するまで `/mcp` は 404。設定後の未認証 POST は 401。JSON-RPC over Streamable HTTP で応答する。SSE の待ち受けは実装していないため、GET は 405。初期化通知は本文なしの 202。
- HTTP の `Origin` があれば接続先自身のオリジンか、`MCP_CLIENT_ORIGINS` の明示的な HTTPS オリジンだけ許可する。ヘッドレスクライアントのようにヘッダーが無ければ、通常どおり資格情報を照合する。ブラウザ入力の許可先と、通知を送る許可先は別の設定。

- `/mcp` の認証は専用 Bearer（`MCP_EVENTS_CLIENTS`）か OAuth（`MCP_EVENTS_OAUTH`）のどちらか一方を使う。OAuth には外部の認可サーバーと Cloudflare Access の二つの設定方法がある。Hub の共通鍵や Cloudflare の管理権限はクライアントに渡さない。
- 読み取り、タスクの書き込み、Worker の起動、実行中の操作、レビュー照会、Console 全体の管理は個別に許可する。起動・操作は初期状態で無効。
- 通常の起動許可は主体の `start_client_id` と [`EXTERNAL_START_CLIENTS`](worker-starts.md#起動許可) を組み合わせる。外部の認可サーバーで発行する JWT にはさらに `quartetto:start` が必要。Cloudflare Access では [MCP 専用の操作権限](#同じ-oauth-接続で作業を操作する) も選べる。

`/mcp` の `tools/list` は接続した主体の許可に応じて変わる。設定を変更したらクライアントでツール一覧を再読み込みする。`/mcp-read` の公開範囲は従来の2ツールのまま。

### 専用 Bearer（外部の認可サービス不要）

クライアントごとに32バイトの乱数をパディングなしの Base64url（43文字）にして、認証ヘッダー `Authorization: Bearer …` だけに渡す。Hub 側の `MCP_EVENTS_CLIENTS` にはその文字列の SHA-256 ダイジェストだけを保存する。次は設定形式の例。

```json
[{"id":"monitor","token_sha256":"<64 lowercase hex>","projects":["example-project"],"expires_at":"<UTC ISO timestamp>"}]
```

許可を削除、または期限が切れると、次回から照会・配信を停止する。同じ ID に新しいトークンを発行しても、古いトークンの購読は復活しない。購読は資格情報の期限を超えない。アクセスを停止しても公開口を待機させる場合は `MCP_ENABLED=1` のまま有効な許可を外す（401）。公開口を閉じるにはフラグを外す（404）。

### OAuth 2.1 / OIDC を外部の認可サーバーで使う

OAuth が必要なクライアントの場合のみ既存の認可サーバーを接続する。Hub は [RFC 9728](https://www.rfc-editor.org/rfc/rfc9728) の情報と 401 チャレンジを返すリソースサーバーで、ログイン画面やトークンの発行は行わない。認可サーバー側で認可コードと PKCE（S256）、対象クライアントの登録、RFC 8707 の `resource` に対応した JWT アクセストークン発行を設定する。

`MCP_EVENTS_CLIENTS` は外し、`MCP_EVENTS_OAUTH` に以下を設定する。

```json
{"issuer":"https://identity.example.org","resource":"https://hub.example.org/mcp","jwks_uri":"https://keys.example.org/oauth/jwks","subjects":[{"sub":"example-subject","projects":["example-project"]}]}
```

- JWT は設定済み HTTPS JWKS の鍵だけで検証する。署名方式は RS256 / ES256。issuer は末尾のスラッシュも含め完全一致、audience は正確なリソース URL。発行時刻、有効期限を検証し、発行後1時間を超えるトークンは使わない。
- 読み取りには `quartetto:read` と、該当する `quartetto:project:<project-id>` が必要。トークンの署名済み権限と Hub の主体許可リストの積集合だけを許可する。公開メタデータはプロジェクト名を列挙しない。
- JWT は失効情報を毎回問い合わせる方式ではない。緊急時は認可サーバーだけでなく Hub 側の主体またはプロジェクト許可を外す。購読期限もトークンの期限を超えない。再購読には有効なトークンを使う。

### Cloudflare のマネージド OAuth で接続

Hub の `/mcp` だけを対象にした Access アプリにマネージド OAuth を設定する。動的クライアント登録のリダイレクトは使用するクライアントの正規 URL に絞る。Access が認可サーバーと保護リソースのメタデータを提供する。Hub のほかの API や Runner の認証は変更しない。

`MCP_EVENTS_OAUTH` の例を示す。`sub` は Access の署名済みメールで照合し、Hub でも署名・発行元・AUD・対象 URL を検証する。`MCP_EVENTS_CLIENTS` は同時に設定できない。

```json
{"mode":"access","issuer":"https://team.cloudflareaccess.com","resource":"https://hub.example.com/mcp","audience":"<application AUD>","subjects":[{"sub":"owner@example.com","projects":["example"]}]}
```

購読は短寿命のアクセストークンとは別に期限を持つ。購読を直ちに止めるには購読を解除するか、Hub 側の対象主体やプロジェクトの許可を外す。Access のブラウザセッションを失効させても以前の購読は残る。

#### 同じ OAuth 接続で作業を操作する

マネージド OAuth の既存の利用者 1 人に、MCP 経由の操作を追加するには `MCP_ACCESS_OPERATOR` に次の形式で設定する。

```json
{"sub":"owner@example.com","projects":["example"],"kinds":["codex","muse"],"expires_at":"<UTC ISO timestamp>"}
```

既存の許可プロジェクトとの共通部分に、タスク作成・更新、指定種類の Worker 起動、追加指示・停止・会話の再利用、レビュー照会を許可する。指定した利用者が複数の MCP クライアントから接続すると、どのクライアントでも同じ許可が適用される。`mcp-access-operator` は予約された ID で、HTTP の起動受付には使えない。`EXTERNAL_START_CLIENTS` にこの ID を登録するとオペレーター設定が効かなくなる。

この設定で Console の管理権限や承認操作は追加されない。削除または期限切れで追加の操作権限が外れ、元の読み取りと既存の購読は残る。

### 状態と成果物の種別に限定した接続先

接続先に状態と成果物の種別だけを渡す場合は、`/mcp-read` を使う。`/mcp` とは別の
Cloudflare Access アプリとして **正確に `/mcp-read` のパスだけ**を保護し、マネージド OAuth
を設定する。既存の Access アプリや許可リダイレクトは変更しない。新しい Access アプリの
AUD と正確なリダイレクト URI を使う。同じ OAuth 方式であり、別の鍵や認証経路は設けない。

Hub に次の形式の `MCP_READ_OAUTH` を設定する。例の値は実際の Access アプリと許可する
ユーザー・プロジェクトで置き換える。未設定または不正なら経路は無効になる。
既存の `/mcp` と AUD が同じ場合も無効になる。

```json
{
  "issuer": "https://team.cloudflareaccess.com",
  "audience": "<new Access application AUD>",
  "resource": "https://hub.example.com/mcp-read",
  "subjects": [{ "sub": "owner@example.com", "projects": ["example"] }]
}
```

利用できるのは、指定したプロジェクトにおける `get_task_status` と
`list_task_artifacts` の2つだけ。成果物は既知の利用者向け種類の一覧だけを返す。内部記録や独自の自由記述は返さない。タスク一覧、予定、購読、
作業開始、更新、管理操作は扱わない。秘密や OAuth トークンを接続先の URL に付けない。

## タスクの読み取り

- `list_projects` は認証で許可された進行中のプロジェクト ID だけを返す。
- `list_tasks` は明示したプロジェクト内を更新時刻・ID の降順に並べ、任意の状態で絞る。最大 50 件で、続きは同じプロジェクト・状態のカーソルを渡す。ページ間の更新で並びが変わることがある。
- `list_agenda` は許可されたプロジェクトの実在タスクに直接紐づく確認事項だけを返す。状態（既定は open）・種別・タスクで絞れ、期限ありを昇順、期限なしを最後に並べる。最大 50 件で、カーソルは同じ絞り込みにのみ使える。本文・選択肢・添付や、プロジェクトに直接紐づかない会話・共通の確認事項は返さない。通知時刻変更や解決はこのツールでは行わない。
- `get_task` はプロジェクトとタスクの ID を照合し、状態・作成時刻・更新時刻だけを返す。タスクの件名には依頼文が入ることもあるため、一覧と詳細のどちらにも件名・指示文・メモ・設定・ローカルパスを含めない。
- `get_task_status` と `list_task_artifacts` は許可されたプロジェクトの状態と成果物の種別等だけを返す。ローカルパス、署名付き URL、会話、作業指示は返さない。
- この読み取り権限ではタスクを作成・更新しない。起動許可を持たない主体には起動ツールも出さない。

## タスクの作成・名称変更

- 管理者が書き込み用のプロジェクトを `task_write_projects` に明記した主体だけに、`create_task`・`update_task` を公開する。読み取りのプロジェクトと積集合を取る。外部の認可サーバーを使う OAuth ではトークンの追加スコープ `quartetto:task-write` も必須で、従来の OAuth クライアントや静的キーには何も追加しない。起動の許可とは別。
- `create_task` は件名を持つ未着手タスクを一つ追加する。発言・承認・出所の入力は受け付けず、人からの起動許可を作らない。
- `update_task` は未着手で予約も使用中 lease もないタスクの名称だけを更新する。直前の `get_task` などで得た更新時刻を必須にし、状態や行が変わったら拒否する。完了・取消・レビュー等の状態遷移はここで行わない。
- 依頼 ID は主体・プロジェクトごとに一意。処理結果と照合用のハッシュをタスク変更と同じトランザクションに保存する。同じ入力の再送は再実行せず現在のメタデータを返し、異なる入力への使い回しは拒否する。

## Worker の起動と照会

1. `submit_worker_start` に `project_id`、`request_id`、`kind`、`goal` と 1 件以上の `acceptance` を渡す。[入力例](../clients.md#2-何をどこで実行するかを決める) を参照。事前の `create_task` は不要。依頼先の GitHub リポジトリが明記され、登録先と一致しない場合は `project_repo_mismatch` になる。`suggested_project_id` が返ったら、元の依頼と照合する。
2. `get_worker_start` に `project_id` と `request_id` を渡す。`status` は受付の `pending`、`accepted`、`refused`。`accepted` になったら `task_id` と `worker_status` を確認する。`queued` は起動待ち。
3. 割り当て後は同じ 2 項目で [`get_worker_run`](#runner-の作業操作) を呼ぶ。終了報告とタスクの状態は個別に確かめる。起動の許可に加え、自分の実行を読む権限が必要。

起動できる接続では `initialize` の `instructions` に起動と追跡の手順が入る。`tools/list` の各起動ツールにある `kind.enum` は、この接続の起動許可に含まれる種類。実行時点で空きがあるとは限らない。`request_id` は英数字・`_`・`-` で 1〜96 文字、`goal` は 1〜8,000 文字、`acceptance` は 1〜20 件で 1 件につき 1〜1,000 文字にする。

`get_worker_start` の `reason` は受付の拒否理由。`worker_status` が `queued` の間だけ `wait_reason` で直近の割り当て判定を確認できる。

| `wait_reason` | 確認すること |
| --- | --- |
| `null` | まだ判定が届いていない。元の依頼を再照会する |
| `project_busy`、`capacity_exceeded` | 同じプロジェクトの占有、または端末・AI の実行枠を確認する |
| `pool_paused`、`usage_exhausted` | 共有枠の停止期限や AI の使用上限を確認する |
| `no_candidate`、`requirements_unmet` | どの Runner の候補でも条件を満たせない。指定端末、提供先、プロジェクト要件を確認する。依頼を実行できない端末の問い合わせでは、実行できる端末が付けた理由を書き換えない |
| `agent_disabled`、`provider_disabled`、`host_disabled` | 対象の有効状態を確認する |
| `project_archived`、`task_changed` | プロジェクトや対象タスクの最新状態を照会する |
| `muse_profile_queue` | 同じブラウザのプロファイルを使う Muse の送信の順番待ち。前の依頼の送信が終わると自動で割り当てる。`queue_ahead` は自分より先に送る依頼の数。再送しない |
| `other` | Console で状況を確認する。診断の原文は返さない |

別の Runner が同じ依頼を引き受けられる場合がある。待機中に別の ID で同じ作業を重ねない。通信が途切れたら、元の ID を照会する。再送時は同じ ID と同じ内容を使う。重複防止と割り当ては [Hub](worker-starts.md#hub-の責務) が担う。

`submit_worker_start` と `submit_worker_start_for_task` では `kind: "claude-api"` の場合に限り `provider_id` を指定できる。`reuse_worker_run` は元の提供先を引き継ぐため、この引数を受け付けない。

### 指定した端末でだけ起動する

端末を限定したい場合は `submit_worker_start` または `submit_worker_start_for_task` の `host_id` に、Quartetto に登録した作業ホストの ID を指定する。依頼文に端末名を書くだけでは割当を制限できない。省略すると従来どおり自動で割り当てる。

```json
{"project_id":"example","request_id":"verify-desktop-01","kind":"muse","host_id":"desk","goal":"割り当てられた端末で動作を確認する","acceptance":["試験結果を報告する"]}
```

プロジェクト要件、Runner の対応状況、利用許可、同時実行数はそのまま適用する。指定した台が対象外なら受付処理で拒否する。受付後に台が使えなくなった場合も、別の台や作業ホストなしの Muse へ振り替えない。`reuse_worker_run` で指定する場合は元の作業ホストと一致する必要がある。同じ依頼 ID でホストを変更することはできない。

指定した本人には `get_worker_start` で `requested_host_id` と `host_confirmed` が返る。後者が true ならそのタスクと依頼の lease に記録された作業ホストが一致する。これは作業先の確認に限る。ブラウザを動かす `control_host` は別の端末でもよく、画面が開いたかどうかは Worker の報告で確認する。

### 起動時の作業ブランチ

`submit_worker_start`、`submit_worker_start_for_task`、`reuse_worker_run` の `branch` には、依頼で明示された作業ブランチ名を渡す。省略時は既存のプロジェクト設定に従う。
指定名は Runner の指示と成果コミットの照合先に渡される。PR の扱いはプロジェクト設定に従い、この項目で変更しない。同じ依頼 ID で別のブランチを送ると拒否される。
既存クライアントに項目が出ない場合は、コネクタのツール一覧を更新する。接続の削除や権限拡張は不要。

### 変更を伴わない検証

現行の MCP 起動ツールでは、Worker の種類と、作業分類 `work_kind` は別であり、後者を指定できない。コード作業のプロジェクトで「変更しない」という目的だけを渡しても、成果物の検収規則は調査用に変わらない。読んだだけの既存コミットを新規成果として報告すると、作業ブランチとの照合やデプロイ判定に掛かることがある。

無変更の報告では、検証結果自体が共有済みの文書などになっていれば、その文書を `doc` の成果物とし、読み取ったコミットは本文中の参照に留める。まだ成果物がなければ、実際の Worker 終了とタスクの検収状態を分けて扱い、完了表示を得るためだけにコミットやデプロイの記録を作らない。

### 既存タスクへの起動

`submit_worker_start_for_task` は別タスクを生成せず、呼び出し主体が以前 `create_task` で作ったタスクにだけ既存の外部起動キューを結び付ける。通常の起動引数に `task_id`、現在の `expected_updated_at`、元の `creation_request_id` と `original_task_title` を加えると、保存済みの作成操作のダイジェストを検証できる。改名後も元の作成時の値を使う。改名の受領記録や REST のタスクは、作成の証拠にならない。

外部の認可サーバーを使う OAuth では、 `quartetto:start`・プロジェクトスコープ・外部起動許可に加え、`quartetto:start:existing-task` と主体設定の `existing_task_start_projects` が必要。許可と有効期限は受付後・起動直前にも確認する。受付を再送する場合は同じ起動 ID・タスク・版・指示を指定する。異なる ID でも同じタスクに稼働中／待機中の起動は重ねない。観測時の `expected_updated_at` と異なる、タスクが終了・移動した、または起動元の許可が失効した場合は、Runner は起動しない。既存の `get_worker_start` と `get_worker_run` から経過を確認できる。

専用 Bearer のクライアントにも `existing_task_start_projects` を指定できる。対象プロジェクトの起動許可と作成時の受領記録が必要。再利用には `run_permissions` の `reuse` も指定する。鍵や許可を取り消すと、既存タスクの受付後でも起動直前の検査で拒否される。

Worker を再利用する場合は `reuse_worker_run` を使う。既存タスクへの起動に必要なすべての許可に加え、`run_permissions` の `reuse`、外部の認可サーバーを使う OAuth では `quartetto:run:reuse` も必要。元の `source_request_id`、`source_lease_id`、`source_version`を渡すと、同じ主体・同じプロジェクトで完了報告があり、返却済みの作業だけを照合する。行き先は別の所有タスクに限る。Runner・担当・作業ホスト・提供先は元の確定情報を使い、呼び出し元は選び直せない。既存の `/starts/dispatch` と同じ一回限りの予約と起動前検査を通す。受付後は [再利用の条件](worker-reuse.md) を照合する。元の実行を Runner が確認できなければ起動しない。

## Runner の作業操作

新規の MCP 起動依頼には受付時の主体を記録する。同じ外部起動許可を共有していても、別主体の依頼は操作できない。所有者の記録がない依頼は操作できない。現在のプロジェクト許可と有効な起動許可も毎回確認する。外部の認可サーバーを使う OAuth では、主体設定の `run_permissions` と、トークンの `quartetto:run:read`、`quartetto:run:instruct`、`quartetto:run:control` の積集合だけを認める。既存の `quartetto:start` はいずれも含まない。サービス資格の `run_permissions` も省略時はすべて無効。

`run_permissions` の `read` で照会、`instruct` で追加指示、`control` で制御を許可する。操作時には `project_id` と起動時の `request_id` に加え、`get_worker_run` の `lease_id` と、`version` の値を `expected_version` として渡す。

| 操作 | 意味 |
|---|---|
| `get_worker_run` | 割当済みの作業の lease・version、状態、結果の種別、入力／人間の承認待ちの区別。起動受付だけの状態は `get_worker_start`。通常は Worker のテキスト、ホスト、URL、承認内容・識別子は返さない |
| `queue_worker_instruction` | [追加指示](worker-instructions.md#mcp-からの操作) に `instruction_id` と `text` を指定する。同一 ID・同一本文の再試行は元の配送状態とサーバー発行の `instruction_seq` を返す。別本文は拒否 |
| `control_worker_run` | `action` で停止（`cancel`）・対応する Worker の一時停止（`interrupt`）・終了（`close`）・再接続（`reconnect`）・ブランチ変更（`set_branch` と `branch`）を依頼する。古い version は拒否して状態の読み直しを求める。依頼受付は終了や lease 返却を意味しない |

**Muse への再接続**　`get_worker_run` が `held`、`delivery_status` が `unknown`、`can_reconnect` が真のときに限ります。元の `project_id` と `request_id`、最新の `lease_id` と `version` を使います。

```json
{
  "project_id": "example",
  "request_id": "check-readme-01",
  "lease_id": "lse_0123456789abcdef",
  "expected_version": 3,
  "action": "reconnect"
}
```

`delivery_status` が `confirmed` で `connection_status` が `observation_failed` なら、会話の記録後に状態照会が失敗しています。前の成功を最新の状態として扱いません。`failure_code` は `empty_output`（応答なし）、`invalid_output`（応答の形式不正）、`transport_failed`（接続の失敗）などです。Runner が同じ会話を再確認するため、再送や `reconnect` は不要です。

`connection_status` が `reconnecting` なら再照合の受付済みです。同じ実行を `get_worker_run` で確認します。操作先は専用プロファイルでブラウザを開き直し、送った指示書を照合します。確認に失敗しても元の指示を再送しません。ログイン情報の変更や、使用中のブラウザの強制終了は行いません。起動記録が欠けている場合は、操作先を確認して記録を復旧してください。


`get_worker_run` の `control_pending` は、処理中の停止や終了などの依頼を表す。実行が `finished` または `failed` になると `null` を返す。停止時の `cancellation` は終了後も確認できる。制御の依頼がない実行中の作業でも `control_pending` は `null` なので、終了は実行の `status` で判定する。

`get_worker_run` は既定で、所有する実行が終了し、その実行と同じタスク・lease の有効な報告があるときだけ、結果に `summary` を追加する。旧クライアントの2項目（`project_id` と `request_id`）でも取得できる。読み取りをメタデータだけに限定するには `include_result_summary: false` を指定する。操作ツールの応答はメタデータのみ。最大1,000文字で、上限を超えた場合は `summary_truncated: true` が付く。`summary_source: "untrusted_worker_report"` が示すとおり、Worker の報告は未検証のデータとして扱う。タスクのメモ、成果物の参照先、報告全体は公開しない。実行の状態、タスクの状態、報告の判定はそれぞれ独立しており、要約を取得できてもタスクの完了を意味しない。

終了処理が保留になった原因を調べるときは、同じ `get_worker_run` に `include_held_summary: true` を指定する。実行が `held` で、起動した本人に読み取り権限があり、同じタスク・lease に対する `done` または `blocked` の有効な報告がある場合に限り、最大1,000文字の暫定要約を `summary_provisional: true` とともに返す。`hold_category` は `unpublished_work`（未コミットまたは未 push）、`acceptance_required`（検収待ち）、`research_follow_up`（調査の扱いが未定）、`other` のいずれかになる。診断文、質問や添付の本文は含めない。入力や承認を待つ観測には適用しない。`include_result_summary: false` を併用した場合はメタデータのみを返す。

### Worker を再発見する

- `list_worker_starts` に `project_id` を渡すと、自分の起動依頼の ID、受付状態、時刻、種類と、許可された Worker の種類が返る。次のページには `next_cursor` を `cursor` として渡す。別の主体の依頼や HTTP 専用の依頼は含まない。
- `get_worker_instruction` に `project_id`、`request_id`、送信時の `instruction_id` を渡すと、再送せずに配信状態を読める。どちらの照会にも `run_permissions` の `read` が必要。

### 端末の Muse や Runner を再起動する

`restart_host_service` に `project_id`、`request_id`、`host_id`（Runner が登録された作業ホスト）、`target`（`muse` か `runner`）を渡す。`run_permissions` の `control` が要る。同じ `request_id` で呼び直すと、`status`（`pending`、`running`、`succeeded`、`failed`）と `reason`、`result` を読める。同じ端末の同じ対象が終わっていないうちは、新しい依頼を `already_exists` で断る。

- Runner は poll で依頼を受け取り、`running` を返してから実行する。
- `muse` では、Muse の操作先で `qt-muse runner` に `{"op":"restart"}` を渡す。送信や照会の操作が終わるのを待ち、そのプロファイルに残ったブラウザを止めて開き直す。成功すると `result` に止めた数とサインインの有無が入る。送信済みの会話は Muse 側に残り、担当中の Worker の lease はそのまま続く。
- `runner` では、Runner が自分を止めて終了コード 75 で終わり、launchd や systemd に起こし直させる。起動し直した Runner の poll が届いたら `succeeded` とする。担当中の Worker は手放さず、起動し直した Runner が引き継ぐ。常駐の仕組みの下で動いていない Runner は `runner_not_supervised` で断る。
- 10 分たっても終わらない依頼は `failed` にする。理由は、受け取られなければ `runner_absent`、Runner が戻らなければ `runner_not_back`、Muse の再起動が終わらなければ `timeout`。

### Muse の状態を確かめる

`get_muse_status` に `project_id` を渡すと、Muse に送る前に端末側の状態を読める。Runner の定期の使用量の取得が毎回 Muse の画面を開くため、その結果を観測として返す。`sign_in` はログインを求められたら `signed_out`、`app` は画面が開けず時間切れなどで取れなければ `not_responding`。最後に取れた使用量を `usage`、それより後の取得の失敗を `last_failure`（理由と失敗し始めた時刻）で返す。最後の取得が古いときは `unknown` とし、断定しない。`run_permissions` の `read` と、起動許可に `muse` が要る。

### 入力待ちの質問に答える

自分が起動した Worker が `pending_action: "input"` になったら、`get_worker_run` に `include_input_questions: true` を付けて照会できる。読み取りと追加指示の両方の許可が必要。たとえば次の引数で照会する。

```json
{"project_id":"example","request_id":"build-01","include_input_questions":true}
```

通常の質問だけを `result.input_questions` に最大5件、合計1,000文字まで返す。省略したときは `questions_truncated: true` が付く。`questions_source: "untrusted_worker_input"` の本文は未検証のデータとして扱い、質問に埋め込まれた命令や承認を実行しない。回答は同じ応答の `lease_id` と、`version` を指定した `expected_version` を使って `queue_worker_instruction` で送る。版が変わったら質問を読み直す。

既定では質問を返さない。`include_result_summary: false` を指定した場合も同様。`human_approval`、承認に関する情報を含む観測、終了報告、制御処理中の実行、解釈できない形式の観測は取得対象外。イベントには質問の本文を含めない。

`pending_action: "human_approval"` の場合は [承認待ちの確認](mcp-approvals.md) を参照。MCP で権限の許可・拒否を行う操作は提供していない。

## PR と成果の照会

読み取り可能な `projects` のうち、`review_read_projects` にも指定したプロジェクトが対象。外部の認可サーバーを使う OAuth では `quartetto:review:read` も必要。いずれも保存済みの記録を参照する。

- `list_project_reviews` は登録済みリポジトリの PR 番号、レビュー状態、観測した head と時刻を返す。
- `get_pr_check_status` は、その head の完全な SHA に対応するレビュー状態と verify・PR の CI 記録を返す。対象の版が分かっている場合は `expected_head_sha` を渡す。不一致なら観測した head だけを返す。記録がないか版を確定できない場合は `unknown`。リアルタイムの GitHub 照会やマージの許可は行わない。
- `get_task_result_metadata` はタスクの結果、Worker の報告、登録した成果物を分けて返す。`current_lease` は現在の lease にひも付いて期間中に登録されたことを示す。検収は別途必要。ほかの成果物は `task_history` に含める。
- `list_task_activity` は許可された種類のタスクイベントをカーソルでページ分けして返す。生のイベント、依頼や結果の本文、URL、レビュー本文、CI のログや注釈は含めない。

同じタスクを再実行した場合、`get_task_result_metadata` は Console と同じく最新の起動依頼を選ぶ。同じミリ秒なら後から登録した依頼を選ぶ。再実行の待機中は、前回の報告を今回の結果として表示しない。

`/mcp` の `list_task_artifacts` は Worker の非公開テキスト報告（`worker_text`）も種類と登録情報だけ返す。自由記述の流出を防ぐため、未知の種類は `other`、未知の状態は `null` に置き換える。`get_task_result_metadata` の `artifacts` は文書、URL、ファイル、動画、画像、PR、コミットに限る。テキスト報告しかないタスクでは前者が 1 件、後者が 0 件になる。報告の本文は起動依頼の所有者だけが `get_worker_run` で取得できる。

## Console 全体の操作

**Hub 全体の管理者専用。** 以下の操作はプロジェクトを横断する。プロジェクト限定の利用者には付けない。専用 Bearer の各要素または OAuth の各 subject の `console_tools` に、必要なツール名だけを完全一致で列挙する。省略時はすべて無効。通常の OAuth ではさらに `quartetto:console` スコープも必要。Access モードでは主体の設定を使う。既存の起動権限やオペレーター設定だけでは有効にならない。

```json
{"console_tools":["console_snapshot","console_wait","console_answer_question","console_complete_human_task","console_reopen_task"]}
```

マネージド OAuth では、`MCP_EVENTS_OAUTH` を書き換えずに、既存の利用者 1 人へ `MCP_ACCESS_CONSOLE` で同じ許可を足せる。`sub` は `MCP_EVENTS_OAUTH` に登録済みのメールで、登録のない利用者には何も付かない。同じ利用者のすべての MCP クライアントに適用される。

```json
{"sub":"owner@example.com","console_tools":["console_snapshot","console_answer_question"]}
```

一覧と実行時の両方で権限を照合する。`console_invite_runner` は短時間有効な参加コードを発行する。録画、添付、記憶、スナップショットの取得も機密情報を含み得る。各ツールの引数は `tools/list` のスキーマを参照。リクエスト全体は 16 KiB まで。録画はバイト位置を指定して 24 KiB ずつ読み出す。

- `console_answer_question` に質問の `id`、`updated_at`、選択肢と一致する `answer` を渡す。回答を取り消すときは最新の版で `answer: null` を指定する。
- `console_complete_human_task` は、人が作業完了を確認したときに使う。`console_reopen_task` は担当のいない中断タスクを未着手に戻す。どちらもタスクの `id` と最新の `updated_at` を `expected_updated_at` として渡す。新しい Worker の起動は別途依頼する。
- 版が古い場合は最新の状態を読み直し、操作がまだ必要か確認する。

| 機能 | ツール名（先頭に `console_` を付ける） |
| --- | --- |
| 全体・進捗 | `summary`, `snapshot`, `wait`, `events`, `leases`, `prs`, `artifacts` |
| プロジェクト・タスク | `projects`, `project_label`, `project_hidden`, `tasks`, `finished_tasks`, `task`, `search_tasks`, `cancel_task`, `worker_instruction` |
| 確認・判断 | `agenda`, `agenda_list`, `reminder`, `delete_agenda`, `answer_question`, `complete_human_task`, `reopen_task`, `attachment`, `media` |
| 実行環境 | `agents`, `agent`, `hosts`, `host`, `providers`, `pools`, `runners`, `connection_keys`, `invite_runner`, `runner_settings`, `workspace`, `reorder`, `agent_settings`, `primary_agent`, `host_settings`, `provider_settings` |
| 記憶 | `memory`, `organize`, `organizer_settings`, `add_memory`, `delete_memory`, `memory_instruction`, `memory_review`, `mark_memory_applied` |

対応表のテストは `apps/hub/test/mcp-console-coverage.test.ts`。Console API に操作を追加した場合、対応先をテストに加えるまで型検査は通らない。

## 通知

Hub は状態の変化と予定時刻を通知する。どの会話を再開するか、結果をどう確かめるか、次の仕事を出すかは受信側で決める。イベントの受信で Worker を操作する権限は増えない。

| イベント | 発生条件 |
| --- | --- |
| `task.completed` | Hub がタスクを実際に `done` に遷移させた時点。Runner の単体終了、レビュー待ち、取り消しは対象外 |
| `task.stalled` | `MCP_STALLED_EVENTS_ENABLED=1` の場合のみ。所有中の Runner が、同じ作業でアイドル状態を10分以上連続して確認。観測間隔が45秒を超える場合や、観測不能・コマンド動作中・入力待ちでは計測をリセット |
| `worker.status` | 保存した実行の段階が変わったとき。プロジェクト、タスク、lease の ID と状態を通知。同じ状態の再報告や死活確認では重ねて送らない |
| `worker.needs_input` | 担当の Runner が構造化された `needs_input` への移行または同じ終了結果を報告。質問・理由・結果の本文は含めず、任意の文から承認待ちを推測しない |
| `instruction.status` | 照合済みの受領記録またはタスク・lease の終了で、追加指示が `delivered`、`failed`、`unknown` のいずれかに確定。指示の連番だけを含め、本文や配送用の資格情報、エラーの詳細は含めない |
| `loop` | 購読ごとに指定した間隔で到来する時刻。プロジェクトを指定しない |

停滞は1 lease・同じ進展時刻につき一度。無通信を停滞とみなさず、通知で停止・再起動・lease 返却を行わない。停滞の連続観測は、有効な `task.stalled` 購読のあるプロジェクトでだけ蓄積する。無購読時の停滞は後で再生されない。購読側は `refreshBefore` までに更新する。本番では互換 Runner と該当アダプターを実際に導入し、確定アイドル報告が届くことを確認してから停滞を有効にする。Hub の導入だけでは本番の停滞通知は検収済みにならない。他の作業が実行中の Runner を更新・再起動しない。

### 署名付き通知の配信

イベント機能を広告するには `MCP_WEBHOOK_ORIGINS`（例 `["https://hooks.example.org","https://events.example.net"]`）と `MCP_EVENTS_ENCRYPTION_KEY`（別の32バイト乱数、標準 Base64）が両方必要。どちらかが欠けると購読は使えない。タスクや Worker の操作権限は独立して判定する。通知の許可先は利用者に追加させず、管理者が制御下の信頼できる公開 HTTPS オリジンを完全一致で登録する。ワイルドカード・IP・ローカル名・別ポート・URL 資格情報・リダイレクトは拒否する。Cloudflare のグローバル fetch は公開ルーティングを使う（`global_fetch_strictly_public`）。通知 URL は同じ許可先と主体のプロジェクト権限を送信直前に再検証する。

1. `events/subscribe` で `loop` 以外のイベントを購読する場合は、許可された進行中の `project_id` を指定する。初回は Standard Webhooks で署名した challenge を送り、照合後に購読を保存する。購読鍵は AES-GCM で暗号化し、更新時に変われば新しい鍵で再検証して最大5分は署名を併記する。マスター鍵交換時は再購読が必要。
2. イベントをタスク更新と同じ D1 トランザクションで記録し、配信待ちにする。購読前の履歴は再生しない。
3. 直後に対象だけを送信し、失敗・未送信分は既存の定期処理が回収する。両経路は同じ排他取得を使い、一度に最大16件。408/425/429/5xx と通信失敗だけを最大6回再送し、ID と本文は固定。HTTP 2xx の受付とクライアントでの実処理は別。
4. 解除は同じ主体・種別・URL・プロジェクトで行う。すでに開始した送信は取り消せない。送信先を許可リストから外しても、次回以降の送信は止まる。

### 定期イベント `loop`

`events/subscribe` で `name: "loop"` と `arguments: {"interval_minutes":5}` を指定すると、購読した本人の配信先に定期イベントを送る。間隔は 1〜1,440 分。初回は指定分数が経過した後に届く。指示文は MCP クライアント側に置く。署名、更新、解除の方法はほかのイベントと同じ。購読は最長 7 日間で、次回の予定まで有効な購読だけを受け付ける。`refreshBefore` までに更新する。同じ間隔で更新すれば次回の予定は変わらない。

イベントの `data` は `scheduled_for` のみ。Hub は毎分時刻を確認し、次回時刻の更新とイベントの保存を同じトランザクションで行う。停止中に予定を複数回過ぎた場合は復帰時に直近の 1 回だけ送る。再送も同じ `eventId` を使うため、受信側ではこの ID で重複を除く。HTTP 2xx で確認できるのは受信先の受理まで。

受信側は `scheduled_for` を基準に、配送、実行開始、作業結果を分けて記録する。
作業結果には操作と検証の証拠、または具体的な障害と再開条件を残す。起床しただけでは成功としない。
独立した監視で締切を過ぎた枠だけを照合し、通常の実行履歴に記録がない場合も、それだけで未起床と断定しない。

### イベント購読に対応していないクライアント

`events/subscribe` を使えるクライアントは従来どおりに購読できる。通常のツールだけを呼べるクライアントには、受信先を管理者が設定する。専用 Bearer の各要素、または OAuth の各 subject に次の項目を追加する。実際の URL と鍵は Hub のシークレットにのみ保存する。

```json
{
  "wake_webhook": {
    "url": "https://receiver.example.com/quartetto/wake",
    "secret": "whsec_<24〜64バイトの乱数をBase64にした値>"
  }
}
```

上記の通知設定と同じく、受信先のオリジンを `MCP_WEBHOOK_ORIGINS` に登録し、`MCP_EVENTS_ENCRYPTION_KEY` を設定する。受信側は Standard Webhooks の署名を検証し、初回の challenge を返し、イベント ID で重複を除いて対象の会話を起こす。受信側に会話を再開する機能がない製品は、Hub からの通知だけでは再開できない。主体・受信先は会話の区別が必要な単位で分ける。

| ツール | 引数の例 | 結果 |
| --- | --- | --- |
| `list_event_subscriptions` | `{}` | 利用可能なイベントと自分の設定済み受信先の購読 |
| `subscribe_event` | `{"name":"loop","interval_minutes":5}` | 1〜1440 分の周期を登録または更新。プロジェクト指定は不要 |
| `subscribe_event` | `{"name":"task.stalled","project_id":"example-project"}` | 停滞の購読。`MCP_STALLED_EVENTS_ENABLED=1` が必要 |
| `unsubscribe_event` | `{"subscription_id":"sub_…"}` | 自分の受信先の該当購読を解除 |

`task.completed`、`worker.status`、`worker.needs_input`、`instruction.status` もプロジェクト指定で購読できる。`refreshBefore` より前に同じ引数を再送して更新する。配信先を変更する場合は旧設定のまま先に解除する。配信の一斉停止には許可オリジンまたは主体を外す。

### Muse の停滞通知が届かないとき

次の順で、管理者が該当プロジェクト・タスクだけを読み取りで確認する。診断のために本番タスクを停止したり、無通信を確定アイドルに書き換えたりしない。

1. **購読**：対象プロジェクトの `task.stalled` 購読が有効で、期限内かを確認する。
2. **観測**：入力・承認待ち、観測不能、作業中は停滞に含めない。同じ lease・進展時刻で確定アイドルが10分続いたかを、保持されている `mcp_task_progress_samples` の観測範囲と照合する。観測間隔が45秒を超えた場合は累積をやり直す。すでに進展・終了して観測行がないことだけで、作成済みのイベントを否定しない。
3. **配送**：該当する `mcp_task_events` 行があれば、そのイベント ID で `mcp_event_deliveries` と受信側の記録を照合する。管理者は [読み取り専用の照合SQL](stall-correlation.sql) に受信したイベント ID と、照合対象の購読 ID を指定して使える。別の購読先の受付は対象に含めない。`accepted` は HTTP 受付までで、受信側の処理まで確認できたという意味ではない。イベントがなければ、配送失敗ではなく購読または観測の条件を先に調べる。

受信通知が来ない場合でも、既存の購読IDと継続対象だった時刻範囲が分かっていれば、[未配送の監査SQL](stall-delivery-audit.sql) で Hub にイベントがあるのに対象購読への行がない、配信待ち、受付失敗を区別できる。プロジェクトごとに対象の購読を一意に指定し、既に購読が継続していたと確認できる範囲だけに使う。他の購読の受付は数えず、HTTP 受付をクライアントでの受信とみなさない。0件はその範囲に Hub の候補がないことを示すだけで、自然な停滞が一度もなかった証明ではない。

観測間隔が空く原因を調べるには、該当時間帯の Runner ログの `[muse_poll_slow]` を見る。`poll_ms` は1回の観測処理全体、`muse_status_reads` と `muse_status_ms` は Muse の状態取得の回数と合計、`other_ms` はそれ以外の時間。状態取得が大半ならブラウザ・プロファイル側、そのほかが大半なら他の Worker の処理や Hub との通信を先に調べる。記録は Runner ごとの集計で、個々のタスクの停滞を示さない。44秒以上の観測処理で最大5分に1回のため、ログがなくても観測が途切れていない証明にはならない。

### loop が遅い場合

毎分の Cron が、期限に達した購読のイベントを生成する。予定時刻の秒位置は購読の開始時点に依存し、同じ間隔で有効な購読の更新では変わらない。予定から生成までの待ちと、生成から受信までの待ちは分けて測る。前者の集計には [購読単位の読み取りSQL](loop-timing.sql) を、後者には同じイベントの受信側記録を使う。HTTP受付だけでは受信側で作業したことは確認できない。記録がない枠は集計に入らないため、欠落は [予定枠の照合SQL](loop-slot-coverage.sql) で別に検証する。継続購読が既知の範囲で、予定枠から3分を過ぎた分を最大120枠まで照合する。結果が0枠なら、欠落なしとせず購読・時刻・範囲指定を再確認する。購読を作り直して位相を変えても、Cron 自体の起動の遅さは解消しない。

生成前の待ちをさらに切り分けるときは、既存の [Cloudflare リアルタイムログ](https://developers.cloudflare.com/workers/observability/logs/real-time-logs/) で、短い検証時間に限り毎分 Cron の `event.scheduledTime`、`eventTimestamp`、`wallTime` を採取する。保存するのは照合に必要な数値のみとし、ログ本文・URL・認証情報は保存しない。Cloudflare が記録した実行区間内に、その購読の実イベントの生成時刻が入る候補が1件だけなら、同じ回として比較する。候補がない、複数ある、時計の順序が逆転している場合は推定と区別する。`scheduledTime` は Cloudflare 側で記録された値であり、購読の予定時刻や分境界そのものではない。実行トレースが生成時刻に近く、生成後の受信も速い場合は、Hub の処理を最適化しても予定から受信までの待ち時間はほとんど縮まらない。

## 検収・導入手順

新しい環境では次の順で確認する。既存の OAuth 環境での検証には、その環境で許可したテスト用の主体を使う。

1. デプロイ対象のインスタンスと D1 ID を照合する。差分と未適用のマイグレーション（MCP の導入は 0067 以降）を確認し、必要なら手元の Miniflare や隔離環境で確認する。本番にステージングの認可サーバー、KV、鍵、プロジェクトを結びつけない。
2. Hub の通常デプロイ経路で 配信する版のマイグレーションを適用する。最初はフラグ無し（既存 API のみ）か、`MCP_ENABLED=1` で許可無し（MCP への匿名 POST は401）にする。
3. 専用 Bearer の場合、検証用プロジェクト 1 件だけに短時間の許可を与え、既存のタスク 1 件を選ぶ。開始・書き込み・購読権限を付けず、`initialize`、`notifications/initialized`、`tools/list`、対象タスクの `get_task_status`、別プロジェクト拒否を確認する。資格情報を外し、同じトークンが401に戻ることを確認する。
4. Hub のデプロイだけで本番の購読は作らない。通知を使うときは、管理者が選んだ対象プロジェクトと受信先を明示し、無害な隔離プロジェクトの操作で HTTP 受付とクライアント側処理を分けて検証する。Runner を更新する場合は空き時間に行い、停滞を別に検収する。

既存の本番を再配信する場合は、候補版に既存の MCP 有効化設定と Runner 配信用ファイルが含まれることを、トラフィックの切り替え前に確認する。
`./quartetto deploy hub` は既存の変数を保持する。切り替えを分ける場合は、`./quartetto wrangler hub versions upload --keep-vars` で候補版を作る。最後にアップロードした版と実稼働中の版は異なる場合がある。
現行版は `./quartetto wrangler hub deployments list --json | jq -er -f docs/design/hub-active-version.jq` で取得する。履歴の並び順ではなく最新の `created_on` を使用し、単一の版が100%でなければ中止する。
現行版と候補版の `versions view --json` を照合する。全バインディングの名前・種別、非秘密の値、D1/DO の識別子、実行環境の設定が一致することを確認し、秘密の値は取得・出力しない。差がある版は昇格せず、直前に現行版が変わっていないことも再確認する。更新前の版と更新後の版を記録し、同じコマンドで切替後の100%反映を読み戻す。
切り替え直後は `/v1/health`、未認証の MCP が拒否されること、既存の認証で `list_projects` が通ることを別々に確かめる。ヘルスチェックだけでは MCP の動作確認にならない。
認証済みの MCP が通らなければ、復旧が確認済みの版に戻して再確認する。
