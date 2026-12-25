# セルフホスト

利用者ごとに Hub、D1、端末の設定を用意する。Hub の中で複数の所有者を区別する仕組みはない。同じ Hub に接続する端末は一人の利用者が管理する。

- ローカルで確かめる場合は [README の手順](../../README.md#ローカルで試す) から始める。
- 外部の対話エージェントを使う場合は、そこから到達できる Hub に [MCP コネクタ](../clients.md) を設定する。Console を公開する場合は Cloudflare Access も用意する。
- 既存の Hub に実行端末だけを追加する場合は [端末の登録と実行の許可](runner-install.md) に進む。

## 管理端末の設定

`./quartetto init` は [接続設定](connections.md) と同じディレクトリに `instance.json` を作る。標準の置き場所は `~/.config/quartetto/`。別の環境は `QT_CONNECTION_FILE` でディレクトリごと切り替える。どちらのファイルもリポジトリに含めない。

- `connection.json` は端末の Hub、ホスト名、用途別の鍵への参照、Runner などの運用設定を持つ。
- `instance.json` は配信先と初期登録に使う値を持つ。`hub_url` と `host` が端末の接続先と違う場合、管理操作は止まる。
- `private/admin` は新規構築時の管理鍵。接続する端末には各用途の鍵を渡す。既存の管理鍵を使う場合は `QT_ADMIN_TOKEN_FILE` に所有者だけが読めるファイルを指定する。

| モード | 初期化の例 | 管理鍵 |
| --- | --- | --- |
| `local` | `./quartetto init` | 新規生成 |
| `create` | `./quartetto init --account <ID> --subdomain <名前>` | 新規生成 |
| `existing` | `./quartetto init --existing --hub https://hub.example.org` | 生成しない |

既存の Workers を配信対象にする場合は `--account` と `--database-id` を指定する。`--name` は Worker 名の接頭辞と D1 の名前に使う。Access は `--access-team` と `--access-aud` の組で設定する。リポジトリは `origin` から求め、`--repo owner/name` で明示できる。`--repo-root` はホストでリポジトリを置く親ディレクトリ。指定がなければこの作業コピーの親を使う。

`init` が中断した場合は同じ引数で再実行できる。初期設定が完了した後は、紛失した管理鍵を自動で再発行しない。

## ローカル開発

`pnpm hub:dev` と `pnpm console:dev` はそれぞれ `./quartetto dev` と `./quartetto dev console` を実行する。
`pnpm hub:migrate:local` も同じ接続設定のローカル D1 を使う。

`./quartetto dev` は設定ディレクトリの `dev-state/` に D1 を用意し、マイグレーションを適用してループバックアドレスだけで待ち受ける。`--migrate-only` は D1 の準備だけを行う。ローカルのサービス名は `connection.json` のパスから決まる。別の環境を並行して起動する場合は、プロファイルの保存先と待ち受けポートを両方分ける。開発用の Hub に管理鍵を渡すファイルはプロセスが終了した時点で消す。

MCP から試すときは `./quartetto dev --mcp-project quartetto` を使う。指定したプロジェクトに限った 1 時間有効の鍵の保存先が表示される。必要に応じて別のターミナルで下記の登録を行い、[ローカルでの呼び出し例](../../README.md#ローカルで試す) で接続する。通常の `./quartetto dev` は MCP を有効にしない。

`./quartetto dev` を実行中に別のターミナルで `./quartetto setup --agents codex` を済ませ、`./quartetto dev console` を起動する。
待ち受けポートは `--port 8788` で指定できる。
起動時に表示される `file://` のファイルを同じ端末のブラウザで開く。
このファイルはログイン用の JWT を含むため共有しない。
有効期間は 1 時間で、サーバーの停止時にファイルを削除する。
有効期限が切れたら `./quartetto dev console` を再起動する。

ローカルの Console は開発時専用の入口を使う。
起動ごとに別の `.localhost` ドメインと署名鍵を使い、最初のログイン時と API 呼び出し時に JWT を検証する。
本番の Console はローカル専用の Cookie を認証に使わない。

## Cloudflare に配信する

リポジトリのルートで `pnpm install --frozen-lockfile` を済ませ、Wrangler で配信先のアカウントにログインする。次の例は Console も配信する。対象のホスト名に自分だけがログインできる Access のアプリケーションと許可ポリシーを設定し、アカウント ID、Workers のサブドメイン、Access のチームドメインと AUD をそれぞれ環境変数に設定しておく。Cloudflare と AI の利用には契約に応じて費用がかかる。

```sh
export QT_CONNECTION_FILE="$HOME/.config/quartetto-cloud/connection.json"
./quartetto init --host desk --account "$CLOUDFLARE_ACCOUNT_ID" \
  --subdomain "$WORKERS_SUBDOMAIN" --access-team "$ACCESS_TEAM" --access-aud "$ACCESS_AUD"
./quartetto deploy --dry-run
./quartetto deploy
./quartetto setup --agents codex
./quartetto connection check runner
```

Hub だけを配信する場合は `--access-team` と `--access-aud` を省き、`./quartetto deploy hub --dry-run` と `./quartetto deploy hub` を使う。MCP は初期状態で無効。配信後に [公開するツールと接続元ごとの権限](mcp-events.md) を設定する。

## 配信の設定

`apps/` 内の `wrangler.toml` はローカル用。`./quartetto wrangler hub …` と `./quartetto wrangler console …` は、配信設定を実行ごとに作り、終了時に消す。D1 の ID と Worker 名は `instance.json` から決める。Console のサービスバインディングは同じインスタンスの Hub だけを指す。Console の配信には Access のチームドメインと AUD が必要。スモークテストはローカルの Console から設定済みの Hub に接続する。

Access の設定があれば `./quartetto deploy console --dry-run` は Hub の配信前にも実行できる。
`./quartetto deploy --dry-run` はバンドルとバインディングを確かめる。D1 の作成、マイグレーション、秘密の送信、配信の記録は行わない。`./quartetto deploy` は Hub と、Access の設定がある場合は Console を配信する。`deploy hub` または `deploy console` で片方だけ配信できる。

新しい環境では同名の Worker や D1 があれば停止する。D1 の ID を記録してからマイグレーションを実行し、初回の Hub 配信にだけ管理鍵と Runner のホスト名を含める。既存の環境と再配信時には Cloudflare の秘密を維持する。配信に使うのは [Wrangler の JSON 形式の秘密ファイル](https://developers.cloudflare.com/workers/configuration/secrets/) で、処理を終えたら削除する。公開先を確認できるまで新しい Hub に管理鍵を使って接続しない。

デプロイした Git コミットは、[環境ごとの実行記録](connections.md)の `deployed.json` に保存する。

## 端末の登録

別の端末でタスクを実行するには、端末から到達できる Hub の Console で「設定」→「マシンを追加」を開く。[端末の登録と実行の許可](runner-install.md)を参照。管理端末だけで待ち受ける `127.0.0.1` の Hub には他の端末から直接接続できない。

運用リポジトリのプロジェクト ID は `quartetto` を使う。
フォークの所有者名やリポジトリ名が異なっても同じ ID で扱う。

管理端末の `./quartetto setup --agents codex` はホスト、Codex、運用リポジトリを登録する。`--agents` を省略した場合の Worker は `claude`。`--agents claude,codex,antigravity` のようにローカルで使う種類を選べる。

別のプロジェクトを追加する例は `./quartetto setup --agents codex --project owner/name`。作業コピーは `repo_root` の直下にリポジトリ名で置く。初期登録では `main` への PR を使う。他のブランチや運用方法を使う場合は [登録項目](registration.md) を確認する。

登録は不足分だけ行い、登録済みの優先順位や無効化は維持する。`--agents` の指定から外しても削除しない。`hub` と `relay` の端末鍵を発行し、Hub の `START_RUNNER_HOST` の一覧にホスト ID がある場合は `runner` も発行する。管理鍵は初期登録のみに使い、通常の起動では端末鍵を使う。登録後に CLI を追加した場合は Relay がホスト情報を報告した時点で割り当て候補に反映する。

## ブラウザを操作する AI の登録

`./quartetto setup --agents muse --control-host desk` は操作先を `desk` に指定する。省略時の操作先は初期設定中のホスト。別のホストを使う場合は先に Hub に登録する。操作先にはログイン済みのブラウザと [qt-muse](../../tools/qt-muse/README.md) が必要になる。実行先にリモートから入る場合は SSH と証明書の設定も必要になる。登録だけではログインや SSH の許可は行わない。

## Claude 互換 API の登録

管理端末では提供先とモデルを登録する。Anthropic 本体の場合は `--base-url` を省略できる。同じ ID の接続先・認証方式・モデルが異なる場合は書き換えない。表示名・並び順・同時実行数はコンソールで調整できる。

```sh
./quartetto provider add example-api --name "Example" \
  --base-url https://api.example.org/anthropic --model example-model \
  --auth-env ANTHROPIC_AUTH_TOKEN
```

実行する端末では同じ ID を指定し、ファイルまたはシークレット管理ツールの出力を標準入力から渡す。値は `connection.json` の隣の `providers/<ID>` に権限 `0600` で保存する。更新時だけ `--replace` を指定する。稼働中の Relay は 20 秒おきに名前の追加・削除を確認し、変更があるときに Hub に報告する。同じ名前での鍵の更新は次の起動時に反映される。コマンドの引数や Hub に API キーは渡さない。

```sh
./quartetto provider put example-api < /path/to/key
```

## 端末側のコマンド

`./quartetto connection --help` で端末鍵の移行・発行・失効を扱う。ファイル名の相対パスは呼び出したディレクトリを基準にする。`tools/instance/bin` を PATH に含めれば、同じチェックアウトで `qt-connection`、`qt-relay`、`qt-gui-run` などを直接呼べる。

## Relay と Runner を常駐させる

`./quartetto start` はログインユーザーの [launchd](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html) または [systemd](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html) にジョブを登録する。OS の管理者権限や Nix は使わない。Mac では GUI にログインし、たとえば `~/src/quartetto` のように常駐ジョブから読める場所に clone する。Linux では systemd のユーザーセッションが必要。起動時に使った Node.js、PATH、チェックアウトの場所を変更する場合は一度 `stop` して再登録する。

起動元のリポジトリが運用設定と一致する場合は、ローカルの既定ブランチに含まれる Worker プラグインを使う。
プラグインの更新は、そのブランチにコミットを取り込んでから起動する Worker に反映する。

```sh
./quartetto start relay runner
./quartetto status relay runner
```

役割を省略すると接続設定の鍵に応じて Relay・Runner・Monitor が選ばれる。Relay の鍵と運用リポジトリがそろっている場合も Runner の設定を確認する。利用量を収集する端末を 1 台に絞る場合は、ほかの端末では上の例のように役割を指定する。登録と実行許可を確認したら [MCP の依頼例](../clients.md) を試す。

- 利用量の収集が必要なら、監視を担当する端末で `./quartetto start monitor` を実行する。Hub は 180 秒間の担当権を発行し、Monitor が定期的に更新する。
- 実行中の作業がないことを確認して `./quartetto stop relay runner` を実行すると、この接続の Relay と Runner を停止し、自動起動を解除する。Hub の登録や鍵は残る。別の接続設定のジョブと Nix のジョブは操作しない。
- Mac のログは `connection.json` と同じディレクトリの `logs/` にある。Linux では `journalctl --user -u 'io.quartetto.*'` で確認できる。

### Nix で監視を常駐させる

`nix build .#qt-monitor` で、Node.js を含む監視用のコマンドを作れる。`result/bin/qt-monitor` は作業コピーや `node_modules` を開かない。macOS の書類フォルダに作業コピーがあっても、常駐ジョブの作業ディレクトリはホームディレクトリにしておく。

`HOME` と必要なら `QT_CONNECTION_FILE` を設定し、ホスト ID と `hub` の端末鍵を用意する。動作確認には `result/bin/qt-monitor --once`、常駐には引数なしで起動する。`./quartetto start monitor` と併用しない。

### 無料枠の使用量を取得する

Console の「Quartetto」に、Cloudflare の無料枠の使用量を表示できる。監視を担当する端末に、配信で使う `instance.json` を `connection.json` と同じ場所に置き、API トークンを環境変数 `CLOUDFLARE_API_TOKEN` か、`QT_CLOUDFLARE_TOKEN_FILE` で指定したファイルで渡す。トークンには Account Analytics の読み取り権限が要る。どちらかが無い場合は取得を省略し、AI の利用枠の取得は続ける。

Hub に送るのは日付ごとの通信・読み取り・書き込みの数だけで、トークンとアカウント ID は送らない。

## 既存の環境を更新する

1. 対話エージェントから実行中の Worker と未処理の依頼を確認する。新規受付を止め、進行中の仕事の報告を待つ。旧版で有効にした常駐ジョブを旧版の `./quartetto stop` で解除する。Nix などで管理しているジョブはそちらで切り替える。
2. 配信先と D1 の ID を確認し、更新前に D1 のバックアップを取る。旧版に固有の一時状態は削除される。必要な情報は先に保存する。
3. 管理端末で新しい版を取得し、`pnpm install --frozen-lockfile`、`./quartetto deploy --dry-run` の順に確認する。同じ版の Hub と Console を `./quartetto deploy` で配信する。Hub 更新時に `0076_resource_runtime.sql` までのマイグレーションを適用する。過去の担当記録は残し、廃止した担当だけが保持していた作業を解放する。従来の起動依頼用の端末鍵は失効する。
4. 各実行端末で [Runner を更新](runner-install.md) する。`./quartetto doctor` と Console の「Quartetto」で接続を、「マシン」で実行許可を確認する。必要な端末でのみ Monitor を起動する。
5. [MCP の接続と起動許可](worker-starts.md#起動許可) を設定し、対話エージェント側でツール一覧を再取得する。小さな確認作業を 1 件依頼し、同じタスク ID を `get_task_status` で追えることと終了報告が読めることを確かめる。

## 診断

まず使う役割の接続を調べる。Monitor の鍵は `./quartetto connection check hub`、初期登録した実行端末の鍵は `./quartetto connection check runner` で確認する。追加した端末が承認待ちの場合は [実行の許可](runner-install.md#実行の許可) を確認する。

`./quartetto doctor` は接続設定、端末鍵の権限、Hub で認証した用途とホスト、実行ファイル、常駐状態を調べる。診断は Hub の設定を書き換えない。`--offline` を指定すると Hub と Claude の認証状態への問い合わせを省く。Mac に SSH 接続しているときに Claude Code のログインを確認できなければ、同じユーザーの macOS ログインセッションで `claude auth status --json` を一度実行する。診断後はその出力を削除する。
複数ホストでは全端末に同じ CLI を置く必要はない。不足した任意の CLI は注意として示し、鍵や必須設定に問題がある場合は終了コード 1 を返す。
