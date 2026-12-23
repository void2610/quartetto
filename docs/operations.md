# Quartetto の運用

[初期設定](design/self-hosting.md) と同じ `QT_CONNECTION_FILE` を使い、操作前に対象の Hub とホストを確認する。作業の状態は Hub に残る。対話セッションを閉じた場合でも、元の依頼を調べてから再送や停止を判断する。

## 作業が進まないとき

| 症状 | 確認する場所 |
| --- | --- |
| 対話相手にツールが出ない | [MCP の接続先と権限](design/mcp-events.md) を確認し、接続先の `tools/list` と手元のツール一覧を比較する。`/mcp-read` は状態と成果物の種類の照会専用 |
| 依頼が届いたか分からない | [MCP の受付と実行](clients.md#3-受付実行タスクの完了を順に確かめる) で元の接続から照会する。別の接続では同じ ID を使っても見えないことがある |
| 依頼が `queued` のまま | Console の「マシン」で実行許可と空き、「Quartetto」で Runner の最終接続、[割り当て条件](design/agents-hosts.md)、利用枠、[作業先](design/runner-install.md#作業フォルダ) を確認する。管理端末の CLI で起動したサービスは `./quartetto status relay runner` で確認する |
| 特定の Mac で動かない | `host_id` に指定した実行先と、Muse のブラウザを開く [`control_host`](design/worker-starts.md#muse-の操作先) を区別する。Hub の更新後は [端末のプログラムの版](design/runner-install.md) も確認する |
| Worker が `held` になった | [実行の状態](design/mcp-events.md#runner-の作業操作) を読み、質問、承認待ち、成果物の不足を見分ける。担当が残っている間は同じ作業を重ねて起動しない |
| 結果や通知が届かない | [タスクの状態](design/task-state.md) と実行結果を別々に確認し、[イベント購読と配信先](design/mcp-events.md#通知) を点検する。通知を受けた後の会話の再開はクライアント側で確認する |

[接続先と鍵](design/connections.md) を調べるには、対象端末で `./quartetto connection check relay`、`./quartetto connection check runner` のように役割を指定する。`./quartetto doctor` で [接続と常駐状態を診断](design/self-hosting.md#診断) できる。

Console の表示だけが古い場合は見出しの行の更新時刻を確認して再読み込みする。MCP でも同じタスクの `get_task_status` を照会する。旧版を使っている場合は [更新手順](design/self-hosting.md#既存の環境を更新する) を参照。

## デプロイ

Node.js 24 と pnpm 10 を利用する。
配信先は `instance.json` で指定する。
Cloudflare の認証には Wrangler のログイン、`CLOUDFLARE_API_TOKEN`、または読み取り可能な `/run/secrets/cloudflare_api_token` を使える。

```sh
pnpm verify
./quartetto deploy --dry-run
./quartetto deploy
pnpm smoke:console
```

Hub だけを配信する場合は `./quartetto deploy hub` を実行する。
Hub のデプロイ時に未適用の D1 マイグレーションがあれば先に適用する。
Console の配信には Access の設定が必要になる。

### デプロイ後のスモーク

`pnpm smoke:console` は試験用の Access 署名鍵でローカルに Console を起動し、管理端末の設定にあるリモートの Hub に接続する。
マシン、AI、利用枠、プロバイダ、プロジェクトが配列で届くこと、Hub の版と、実行されなかった依頼の一覧を取得できることを確認する。
成功時には `SMOKE RESULT: OK` が表示される。
実際の Access のログインはブラウザで別途確認する。

## Hub の読み取り行数を手元で測る

D1 の無料枠は読み取り 500万行/日です。本番の D1 には重い問い合わせを投げず、手元の D1 に本番に近い件数（`apps/hub/test/read-cost-seed.ts`）を入れて、問い合わせごとの `rows_read` と実行計画を書き出します。

```sh
cd apps/hub && READ_COST_OUT=/tmp/read-cost pnpm exec vitest run test/read-cost-profile.test.ts
# /tmp/read-cost/report.json に呼び出しごとの合計と、文ごとの rows_read・EXPLAIN QUERY PLAN が出る
```

snapshot 1回の読み取り行数の上限は `apps/hub/test/read-cost.test.ts` が普段のテストで確かめます。

## Hub を直接呼ぶ

管理端末では [接続設定](design/connections.md) から Hub の URL と端末鍵を取得する。
次の例は Quartetto の作業コピーのルートで実行する。

```sh
./quartetto connection check hub
node --import tsx --input-type=module <<'JS'
import {connection} from "./tools/connection/src/files.ts";
const hub = connection("hub");
const response = await fetch(`${hub.hubUrl}/v1/hosts`, {
  headers: { Authorization: `Bearer ${hub.token()}` },
  redirect: "error"
});
if (!response.ok) throw new Error(`HTTP ${response.status}`);
console.log(await response.json());
JS
```

## Hub への登録

Hub は動きを変える値を補わない。登録の項目と、エージェントの kind ごとの config の鍵はすべて必須で、欠けた書き込みは 400 (`validation_failed`、メッセージと `details` に欠けた項目の名前) で断られる。「無し」は `null` や `[]` で明示する。項目の一覧は [docs/design/registration.md](design/registration.md)。

main に直接コミットするリポジトリは `config.branch_policy` を `{"mode": "direct", "base": "main"}` に、PR で入れるリポジトリは `{"mode": "pr", "base": "<既定のブランチ>"}` にして登録する。

管理端末で `./quartetto setup --agents codex --project example-team/sample` を実行すると、未登録のリポジトリを `main` 向けの PR 運用で登録できる。
登録済みのプロジェクトの運用はコンソールか `PUT /v1/projects/:id` で変更する。

## qt-muse の起動と作り直し

[Muse の操作先](design/worker-starts.md#muse-の操作先) で、実際に Runner や Monitor が使う `qt-muse` のパスと配布方法を確認する。SSH 経由、常駐ジョブ、対話シェルで `PATH` が異なる場合がある。

- Nix で配布する場合は [監視の常駐手順](design/self-hosting.md#nix-で監視を常駐させる) に従い、ビルドと参照先の切り替えを行う。
- 作業コピーを使う場合は `tools/qt-muse/bin/qt-muse.mjs` を呼ぶ。起動時に `build.mjs`、`tools/qt-muse/src`、`packages/core/src` の更新を確認し、必要なら `dist/cli.js` を作り直す。`rebuild-failed` が出た場合は前の版のまま動くことがある。

作業コピーを使い、まだ同名のコマンドを置いていない場合の例。

```sh
mkdir -p "$HOME/.local/bin"
ln -s "$PWD/tools/qt-muse/bin/qt-muse.mjs" "$HOME/.local/bin/qt-muse"
```

## Muse を Mac に入れる鍵

Muse の VM は Hub が発行する 1 時間の SSH 証明書と中継を使い、鍵に許可された Mac に接続します。
使うのは Muse 専用の鍵 (範囲つきトークン) だけです。D1 にはハッシュだけを置き、平文は発行の応答に1度だけ出ます。

この鍵で通るのは次だけで、ほかの `/v1` はすべて 403 です。

- `POST /v1/ssh/cert` (host は鍵に許したものだけ)
- 中継の `open`・`up`・`down`・`close`・`status` (同じ host だけ)
- `GET /v1/muse/hosts` (許した host のユーザーとホスト鍵)
- `GET /v1/muse/tool` (道具 `qt-muse-ssh` の1ファイル。Hub の URL を焼き込んで返す)

### 発行と取り消し

管理用の `HUB_TOKEN` を保存した本人だけが読めるファイルを `QT_ADMIN_TOKEN_FILE` に指定し、管理端末で呼びます。端末の `hub` 鍵には発行や失効の権限がありません。

```sh
quartetto_admin_request() {
  printf 'Authorization: Bearer %s\n' "$(cat "${QT_ADMIN_TOKEN_FILE:?}")" | curl -fsS -H @- "$@"
}
HUB=$(node --import tsx --input-type=module -e 'import {requireProfile} from "./tools/connection/src/profile.ts"; console.log(requireProfile(process.env).hub_url)')
# 発行。name と hosts は必須。応答の key が平文で、ここでしか見られない
quartetto_admin_request -X POST -H "Content-Type: application/json" \
  "$HUB/v1/muse-keys" -d '{"name":"muse","hosts":["host-a","host-b"]}'
# 一覧 (平文とハッシュは出ない)
quartetto_admin_request "$HUB/v1/muse-keys"
# 入れる host の置き換え。鍵の平文は変わらないので、Muse の秘密の設定は貼り替えない
quartetto_admin_request -X POST -H "Content-Type: application/json" \
  "$HUB/v1/muse-keys/<id>/hosts" -d '{"hosts":["<Mac の名前>","<Windows のホスト ID>"]}'
# 取り消し。以後その鍵は 401
quartetto_admin_request -X POST "$HUB/v1/muse-keys/<id>/revoke"
```

host は中継名で書きます。ホストの `ssh_host` が `ssh://ユーザー@ホスト:ポート` の形なら、そのホストの部分です。

### 人間が Muse の秘密の設定に貼る

鍵を Muse の会話の文に書かないため、人間が1回だけ Muse の秘密を入れる設定に貼ります。

1. 管理端末で発行した鍵 (`qtm_` で始まる文字列) を受け取る。
2. Muse の秘密 (環境変数) の設定を開き、名前を `QT_MUSE_KEY`、値をその鍵にして保存する。
3. 接続先のホストの `access_policy` に許可した作業の範囲を書く。作業ホストが未指定の実行は Muse の `config.mac_access` を使う。許可しない場合は `null` を指定する。Runner は許可された接続範囲を指示書に含める。

### Muse の VM での使い方

```sh
printf 'Authorization: Bearer %s\n' "$QT_MUSE_KEY" | curl -fsS -H @- \
  "${QT_HUB_URL:?}/v1/muse/tool" -o ~/qt-muse-ssh.cjs
node ~/qt-muse-ssh.cjs ssh <host> hostname
```

- 道具は `~/.ssh/quartetto/` に専用の鍵 (`muse_ed25519`)・host ごとの証明書・`config`・`muse_known_hosts` を書き、`ssh -F ~/.ssh/quartetto/config` で入ります。既存の `~/.ssh/config`・鍵・ssh-agent・known_hosts は使いません。
- 証明書の期限まで10分を切ると取り直します。発行は Hub 全体で1分に5回までです。
- ssh を直接使うときは `node ~/qt-muse-ssh.cjs setup <host>` の後に `ssh -F ~/.ssh/quartetto/config <host>` で入ります。
- 頼るのは node (18 以上)・ssh・ssh-keygen だけです。道具は `tools/qt-relay/src/muse-cli.ts` から `pnpm build:mods` が `apps/hub/src/generated/muse-tool.ts` へ束ね、Hub のデプロイで配る版が変わります。

### 道具が無いとき

- node が無い: 管理者権限なしで、公式の配布物を展開して使います。

  ```sh
  curl -fsSL https://nodejs.org/dist/v24.11.1/node-v24.11.1-linux-x64.tar.xz | tar -xJ -C ~
  ~/node-v24.11.1-linux-x64/bin/node ~/qt-muse-ssh.cjs ssh <host> hostname
  ```

  arm の VM では `linux-arm64`、macOS では `darwin-arm64` の配布物に替えます。
- ssh・ssh-keygen が無い: OpenSSH のクライアントを入れます (Debian 系は `apt-get install -y openssh-client`、Alpine は `apk add openssh-client`)。入れられなければ、Muse は試したコマンドと出力を貼って needs_input で止まります。
- 中継は HTTPS だけで通るため、VM から Hub の URL に届けば Tailscale もポートの開放も要りません。

## Console をログイン後の画面で撮る

実データを含まない試験は [合成データでの画面確認](design/console/README.md#表示と操作のテスト) を使います。配信先の Hub に接続して画面を撮る場合は、以下を実行します。画像にタスクや接続先が表示されるため、保存場所と共有範囲を確認してください。
Access は試験用の鍵で通し、撮り終えると一時の設定と鍵を消します。

```sh
tools/console-shot/run.sh <画像を置くフォルダ>
```

## Console のログインがすぐ切れるとき

Cloudflare Access が別のオリジンのログイン画面に転送すると、画面からの API 呼び出しが止まることがある。
`apps/console/src/session.ts` の `apiFetch` は `redirect: "manual"` で応答を受け取り、`opaqueredirect`、401、403 を検出したときに画面を読み直す。
ログイン要求が続く場合は、対象アプリと組織のセッション期限、ID プロバイダーのログイン状態を確認する。

## AI の利用枠

Monitor は利用量を集めて Hub の pool に記録する。Hub は割り当て時に共有枠の停止期限などを確認する。MCP の権限は [接続ごとに設定する](design/mcp-events.md#本番の公開口と権限)。測定が止まった場合は `./quartetto status monitor` と `./quartetto connection check hub` で担当端末を確認する。

### Claude の使用量

利用枠に達した場合、Monitor は [使用量に基づく一時停止](design/agents-hosts.md#利用量の測定) を反映する。手動で指定した停止期限は別に保持する。Claude 互換 API を使う場合は提供先の利用枠も確認する。

### Muse の使用量

週間分を100%使っても追加トークンが残っていれば Muse に割り当てる。使用量の判定は週間分の消費中は週間分、追加分の消費中は追加分を基準にする。追加分も使い切った場合は、週間分のリセットまで別の候補に回す。

Monitor が Muse の使用量を取得できないときは、操作ホスト、`qt-muse usage` の実行環境、ブラウザのログイン状態を確認する。

### agy の使用量

- 監視プロセスが5分ごとに、監視ホストで `agy usage --json` を流し、Hub の pool `google-pro`（agy のエージェントの pool）の `usage` に書く。枠はアカウントごとなので、どのホストで測っても同じ値になる。
- agy の枠はモデルの組（Gemini と、Claude・GPT）ごとに 5時間・1週間の窓を持つ。エージェントの `config.model` が Claude か GPT ならその組を、無ければ既定のモデルが使う Gemini の組を、`five_hour`・`seven_day` の窓として書く。Console はリソースの画面の pool のカードと、agy のエージェントの詳しい画面に出す。

## 負荷の高い作業を実行するとき

対象の Mac で Worker を起動する準備中に、タスクの設定と作業フォルダから必要なメモリを見積もる。
コンソールのリソースからホストを開くと判定基準を確認できる。
各回の見積もり、利用中のメモリ、判定理由は、タスクの経過 (`console_task`) に残る。

判定は [作業の定義](../packages/core/src/pure/workloads.ts) を参照する。
タスクに `workload` があればその種類を使い、指定がなければ作業フォルダの目印を定義順に探す。
Unity のプロジェクトでは README の編集だけでも Unity の見積もりを使う。
`memory_mb` に正の整数を指定すれば、その値を優先する。

総メモリからシステム用に 6 GiB を確保し、すでに動いている対象プロセスごとに所定の見積もりと RSS の大きい方を差し引く。
残量が次の作業の見積もりに届かなければ、起動を保留して lease を返す。
対象プロセスがまだなく、個別のメモリ指定もない場合は、`allowFirst` のある種類に限り最初の起動を許可する。
ホストの情報が取得できない場合は起動を許可し、総メモリだけが不明な場合は 16 GiB と仮定する。

Worker の終了時の処理は[準備と後片付け](design/worker-lifecycle.md)を参照する。

## Mac で署名を伴うビルド

SSH セッションでは Mac のログインキーチェーンを利用できず、`xcodebuild` の署名が `errSecInternalComponent` で失敗する場合がある。署名を伴うビルドは [qt-gui-run](../tools/qt-gui-run/README.md) を使い、`qt-gui-run -- xcodebuild …` の形で GUI セッションから実行する。
